# Actualizar el precio de un producto con modelo de precio y unitario de la línea Por unidad (30-12)

Dos cambios del mismo plan (roadmap F23 y F29), aprobado por Domi el 30-12. Sin migración ni funciones nuevas en la base.

## 1 · Actualizar el precio (F23)

Caso: SimpliRoute. En CTR-2026-114 no había forma de subir el precio de diciembre (0,77 → 0,88 UF por vehículo): el producto de julio a
diciembre ya tenía creada su renovación de enero y todo cambio de precio se bloqueaba (`item_already_renewed`). En CTR-2026-308 el
aumento de una renovación quedó dentro del MRR inicial, sin Expansión. Soporte subió a mano el precio de 23 contratos por base de datos.

### Pedido

El mismo `price_model_change` con una marca en el ítem:

`{ type: 'price_model_change', items: [{ item_id, price, price_update: true }] }` (un ítem; sin `quantity`, `discount_value` ni `billing_method`).

`price` es el modelo completo con los valores nuevos (`PriceSpecDto`). Con `price_update` se exige que el producto **ya tenga modelo de
precio** y que `model`, `quantity_type` y la métrica sean los de hoy: si no, error de campo `price_update_changes_model` en
`change.items.0.price.model` (el mensaje indica "Cambiar el modelo de precio" o "Cambió el precio y/o la cantidad"). Otro modo de cobro
se rechaza en `change.items.0.billing_method`. Los mismos valores de hoy: `price_model_unchanged`.

### Desde qué período rige

| Fecha efectiva               | Camino                                   | Qué pasa con el ítem                                                                                          |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Posterior al inicio del ítem | Corte (`planPriceModelChange`)           | El ítem termina el día antes del período elegido y nace un RENEWAL con el precio nuevo (`prices.version + 1`) |
| El inicio del ítem (o antes) | En su lugar (`planPriceModelCorrection`) | El ítem se reescribe (`update_item` + `set_item_price`), sin ítem nuevo                                       |

El camino en su lugar conserva sus bloqueos: facturas emitidas del producto (`issued_invoices_for_item`), ajustes vigentes
(`item_with_adjustments`), Por Emitir facturada por OC y período cerrado. Con `price_update` los mensajes piden elegir un período posterior.

### Producto ya renovado

Con `price_update`, `assertRemovable(item, true)` deja pasar un ítem con `renewed_by_item_id`. La renovación tiene que partir el día
siguiente al fin del ítem; si no, bloqueo `item_already_renewed`.

-   **Corte**: el tramo nuevo queda entre el producto y su renovación. Operación nueva `set_renewal_base { item_id, renews_key,
renewal_base_unit_price }`: la renovación pasa a `renews_item_id` = tramo nuevo, el tramo nuevo a `renewed_by_item_id` = renovación, y
    la renovación guarda como unitario base el mensual del tramo ÷ su cantidad (null si su mensual es igual). Así
    `apply_renewal_price_split` mide el delta de la renovación contra el valor nuevo y el alza no se cuenta dos veces. Ejemplo
    CTR-2026-114 a 0,80: +1,98 en diciembre y +5,28 al partir la renovación (antes: +7,26 completo en enero).
-   **En su lugar**: `set_renewal_base` sin `renews_key` sobre la renovación ya creada, con la misma regla.
-   Las facturas de la renovación no se tocan. Aviso `renewal_kept`.

### MRR

| Caso                                                  | Registro                                                                                                                                                                                                        |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Corte                                                 | El RENEWAL nuevo guarda `renewal_base_unit_price` (mensual anterior ÷ cantidad) y el calendario separa el delta como UPSELL / DOWNSELL en el mes del corte. Evento `UPSELL` / `DOWNSELL` subtipo `price_update` |
| En su lugar, el ítem es una RENEWAL sin unitario base | `set_renewal_base` con el mensual **anterior** ÷ cantidad: el delta queda como UPSELL / DOWNSELL en el primer mes del ítem. Evento `UPSELL` / `DOWNSELL`                                                        |
| En su lugar, la RENEWAL ya traía unitario base        | Lo conserva: el delta se mide contra lo que renovó                                                                                                                                                              |
| En su lugar, el ítem es NEW (u otra categoría)        | Entra con el valor actualizado, sin delta. Evento `ITEM_CORRECTED` subtipo `price_update`                                                                                                                       |

Título del evento: "Actualización de precio". `metadata.price_model` agrega `price_update: true`, `manual_periods` y `renewal_item_id`.

### Facturas por emitir

Igual que F22: cada línea rehecha vuelve a la Por Emitir que ya cobraba ese período y la factura conserva su fecha. Además:

-   **Cantidad editada a mano en un producto por consumo** (`quantity_source = 'manual'`): la línea rehecha conserva esa cantidad, toma el
    precio nuevo y sigue marcada como editada a mano. Aviso `manual_quantity_kept`. No se crea ningún consumo.
-   **Consumo con unitario o monto propio del período**: se conserva tal cual. Aviso `consumption_own_price_kept`.
-   **Producto de cantidad fija con línea editada a mano**: la línea vuelve a la cantidad acordada con el precio nuevo. Aviso `manual_edit_replaced`.

### Front

Intención **"Actualizar el precio (mismo modelo, valores nuevos)"** en Modificar contrato (`ActualizarPrecioForm`): producto con modelo
de precio, bloque "Precio de hoy", selector **Desde qué período** (períodos por emitir del producto; fija `effective_date`) y el editor
de precio con el modelo y la métrica bloqueados (`PrecioItemEditor lockModel`). El schema de la BFF acepta `price_update` y exige `price`.

Textos corregidos de paso: el aviso bajo la fecha efectiva de "Cambiar el modelo de precio" habla del período ("desde el período que
parte el …") y no de la fecha de la factura, que en cobro vencido es posterior; la categoría `ITEM-CORRECTED` del historial se muestra
"Corrección".

### Tests

`contract-price-update.spec.ts` (13, con los casos CTR-2026-114 y CTR-2026-308) y un caso en `contract-changes.service.spec.ts` (escritura
de `set_renewal_base`). Front: `ActualizarPrecioForm.test.tsx`, `intenciones.test.ts`, `cambios-modelo-fecha.test.ts`,
`PrecioItemEditor.test.tsx`, `ModificarContratoDrawer.test.tsx`.

## 2 · Unitario de la línea Por unidad (F29)

Caso: CTR-2026-106. 7,77 vehículos × 1,1 UF = 8,547 se guardaba como neto 8,55 UF y unitario 1,100386 (8,55 ÷ 7,77). En pesos, la
factura convertía el neto redondeado (356.144,95) y el ERP multiplicaba cantidad por unitario (356.019,99): $125 de diferencia.

### Regla

Una línea es **Por unidad simple** cuando su desglose es una sola sublínea de cargo con unitario, sin cargo fijo, cuyo monto es
cantidad × unitario (`plainUnitOf`). Sin unidades gratis, descuento, mínimo ni tope, que serían otras sublíneas.

-   Su `unit_price` es el del precio (o el informado para el período), no `subtotal ÷ cantidad`.
-   En una moneda distinta de la del contrato: unitario = unitario × tasa (6 decimales) y neto = cantidad × ese unitario
    (`plainLineAmounts`). Es la multiplicación que hace el ERP. El IVA guarda la proporción del de la línea.
-   El resto de las líneas (tramos, paquete, asiento, con gratis, descuento, mínimo o tope) sigue como antes (`spec-pricing-v2.md` §3.6).

### Dónde se aplica

Motor (`priceLine`, `splitInvoiceLines`), registro y corrección de consumo (`consumption.ts`, `consumption.service.ts`), generación de
facturas (`billing-engine.ts`: `fixedFxAmounts`, `valuateMulticurrencyLines`), multimoneda por pares (`multicurrency.ts`:
`valuateLinesByPair`, `revalueByPair`, `singleRateAmounts`), emisión con el tipo de cambio del día (`invoice-scheduler.service.ts`,
`contract-invoices.ts`, `contract-invoices.service.ts`, `contract-invoice-dte.service.ts`) y los cambios de contrato que revalorizan
(`contract-changes.ts`, `contract-changes.service.ts`, `invoice-edit.ts`, `multicurrency-invoices.ts`).

### Qué no cambia

-   Facturas emitidas y sus notas de crédito espejo (copian lo emitido).
-   Una Por Emitir calculada antes conserva sus números hasta que se recalcula: corregir su consumo, cambiar el precio o emitirla con el
    tipo de cambio del día.
-   Líneas editadas a mano: al editar se pierde el desglose y la línea convierte su neto como siempre.
-   El cambio de moneda o de tasa de una factura de una sola moneda hecho por SQL (`update_invoices_fx`), la facturación parcial por OC y
    Reorganizar facturas: siguen convirtiendo el neto.

### Tests

`plain-unit-line-amounts.spec.ts` (14, con el caso CTR-2026-106) y `pricing-engine.spec.ts`.

## 3 · El modo de cobro de un producto por consumo es libre (31-12, F30)

### Qué pasaba

Soporte (31-12) validó "Actualizar el precio" en producción y encontró que rechazaba los productos por consumo con cobro Anticipado
("Un ítem por consumo se factura Vencido"), aunque esa opción no cambia el modo de cobro. En SimpliRoute son 33 productos vigentes en 27
contratos (todos por unidad, 23 ya renovados), cargados antes de que existiera la regla; por ejemplo CTR-2026-106, 92 y 223.

### Decisión (Domi, 31-12)

No se exige Vencido en ningún camino: un producto por consumo puede facturarse anticipado, por ejemplo el día 30 del mismo período. Se
deja flexible, sin bloqueos.

### Qué cambió

-   API: se quitó la validación de `contract-changes.ts` (producto nuevo con precio inline o de catálogo, `planPriceModelChange` y
    `planPriceModelCorrection`), de `contract-drafts.service.ts` (alta y edición del borrador), de `quotes.service.ts` (cotización) y el
    bloqueo `metered_advance` de `contract-activation.service.ts`. Se eliminó la constante `METERED_ADVANCE_MESSAGE`.
-   El motor no cambia: ya trataba los dos modos por igual. Anticipado emite al inicio del período con la cantidad base
    (`quantity_source = pending`, aviso "Consumo por informar") y la línea se recalcula al registrar el consumo; si la factura ya se
    emitió, registrar el consumo ofrece las dos salidas de siempre (complementaria o anular y reemitir).
-   Front: se quitaron las validaciones espejo (`contratos-schemas.ts`, `cotizaciones-schemas.ts`). `PrecioItemEditor` **propone**
    Vencido solo al pasar de cantidad fija a consumo (`suggestsArrearsBilling`, antes `requiresArrearsBilling`) y ya no vuelve a forzarlo
    al editar el precio. Textos de "Cambió cuándo se factura", del alta y del catálogo de precios actualizados.

### Tests

`contract-price-update.spec.ts` (caso CTR-2026-106: corte en diciembre, desde el inicio de la renovación y modo de cobro),
`contract-price-model-change.spec.ts`, `contract-pricing.spec.ts`; en el front `PrecioItemEditor.test.tsx`, `pricing.test.ts`,
`contrato-form.test.ts` y los tests de los esquemas de contratos, cambios y cotizaciones.

