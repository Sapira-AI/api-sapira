# Cambio de precio o cantidad en un ítem con descuento: unitario de lista y descuento explícito (23-11)

Origen: bug de soporte del 23-11 (SimpliRoute, Villarreal División Equipos, CTR-2026-223, cotización de upsell
`006RO00000fr8UTYAY`). Un upsell de +1 unidad quedaba en la vista previa como DOWNSELL.

## El bug

Ítem PATHFINDER+: 44 × MXN 968 con 10 % de descuento = 871,20 c/u, MRR 38.332,80. Cotización de upsell: 1 × 968 con 10 %.

Para la API, en `item_change`, `unit_price` es el unitario **de lista, antes del descuento**, y sin `discount_value` conserva el
descuento del ítem (`mensual_nuevo = cantidad × unitario × (1 − descuento)`). El front no usaba ese mismo par:

| Defecto del front | Efecto |
|---|---|
| `itemChangeRow` cargaba el unitario **efectivo** (871,20) junto al descuento del ítem (10 %) | Con solo elegir el producto, MRR nuevo 34.499,52 (un downsell falso de −3.833,28). En todo ítem con descuento % en modo mensual, también en el camino manual y en "Cambió cada cuánto se factura o el plazo" |
| La precarga desde la cotización comparaba el unitario de lista cotizado (968) con el efectivo del contrato (871,20) | No los veía iguales: precargaba "Solo el cambio › Precio +22" en vez de "Cantidad +1" |
| Descuento % vacío: la pantalla calculaba con 0 % y el pedido lo omitía | La API conservaba el 10 % y lo aplicaba sobre un unitario que ya lo traía: 45 × 871,20 × 0,9 = 35.283,60 → DOWNSELL −1 × 3.049,20 |
| El descuento "Monto fijo" se copiaba al campo Descuento % | Se mostraba un monto como porcentaje |

Vista previa real (solo lectura, fecha efectiva 2026-12-01, origen la cotización), antes del arreglo:

| Pedido | Resultado |
|---|---|
| `{ quantity: 45, unit_price: 871.2 }` | DOWNSELL −1 × 3.049,20 · MRR 49.310,23 → 46.261,03 |
| `{ quantity: 45, unit_price: 871.2, discount_value: 0 }` | UPSELL +1 × 871,20 · MRR → 50.181,43 |
| `{ quantity: 45, unit_price: 968, discount_value: 10 }` | UPSELL +1 × 871,20 · MRR → 50.181,43 |

## La regla (un solo camino)

**El pedido de `item_change` lleva el unitario de lista y el descuento, siempre los dos.** Es lo que ya enviaban los cambios
programados (`scheduled-changes.ts`: `mrr ÷ (cantidad × (1 − descuento))`) y el modo anual del front. Se descartó enviar el unitario
neto con descuento 0: borra el descuento de las líneas de factura y deja el ítem con 10 % y sus ajustes con 0 %.

## Qué cambió

**API** (`src/modules/contracts/contract-changes.ts`, `scheduled-changes.ts`; sin cambios de esquema):

- **`discount_value_required`** (400 en `change.items.N.discount_value`): si el ítem tiene descuento % y el pedido trae `unit_price`
  sin `discount_value`, se rechaza. No se adivina si el unitario ya trae el descuento. No aplica a ítems sin descuento %, con
  "Monto fijo", con modelo de precio (el unitario lo fija el motor) ni a pedidos sin unitario. Vale también para frecuencia y plazo.
- **`quote_direction_mismatch`** (blocker): con origen cotización de upsell o downsell (`quoteDirection`), el cambio no puede salir en
  la dirección contraria. Una renegociación o un origen manual no tienen dirección.
- **Cambios programados**: el pedido que arman lleva `discount_value` cuando el ítem tiene descuento %.
- **Subtipo del evento**: `RENEGOTIATION` solo si cambia el unitario **neto** (968 con 10 % y 871,20 sin descuento son el mismo).
- **Vista previa**: cada línea de `invoices.*.detail.lines[]` y su `before` traen `discount_pct`, así
  `quantity × unit_price × (1 − discount_pct / 100) = subtotal`. Antes "45 × 871,20" aparecía junto a un subtotal de 35.283,60.

**Front** (detalle en `front-sapira/app/(protected)/contratos/README.md` → "Regla única del pedido de `item_change`"):

- `itemChangeRow`: unitario de lista (`unit_effective ÷ (1 − descuento)`) y descuento % del ítem (`itemDiscountPct`, solo "Porcentaje").
- `toCambioPayload`: `discount_value` siempre explícito (vacío = 0 %). El campo Descuento % muestra lo que viaja.
- `extraFromQuoteLine` y `prefillFromQuote`: neto contra neto; el monto que se reparte es el neto cotizado; en una cotización de
  totales, unitario y descuento de la cotización viajan juntos.
- Textos: "Hoy" y "Queda" con lista, descuento y neto ("44 × MXN 968,00 − 10 % = MXN 871,20 c/u"), "Antes del descuento" bajo el
  unitario, y "44 × MXN 968,00 − 10 %" en las facturas afectadas.

## Upsell de cantidad: la línea del producto se actualiza (Domi 23-11)

Al probar el arreglo, la vista previa mostraba el aumento como una línea aparte ("PATHFINDER+ Nueva, 1 × 871,20") junto a la línea
de 44. Era la regla vigente (S3-14: línea propia por defecto, neta opcional). Decisión de Domi: si se suma cantidad a un producto que
ya existe, al mismo unitario y descuento, **las facturas por emitir se actualizan en su línea** (44 → 45) y se recalcula el resto.

- **Cuándo aplica** (`quantityUpsellMerge`): UPSELL con cambio de cantidad y el mismo unitario neto (subtipo `quantity`), sin modelo
  de precio. Las Por Emitir del producto con período desde el cambio pasan a `cantidad nueva × unitario × (1 − descuento)` en la
  línea del ítem base; las líneas de ajustes anteriores del mismo producto en esas facturas se funden en ella.
- **Lo único que sigue con línea propia**: los días que no caben en una línea reescribible, es decir el resto de un período **ya
  emitido** o **ya empezado** (fecha efectiva a mitad de período). Ese tramo va prorrateado por días en la factura del próximo ciclo
  o suelta con "Cobrar ahora", como antes. Desde el período siguiente, una sola línea.
- **Cuándo no aplica** (va con línea propia, como antes, para no perder cobro): alguna factura del producto desde el cambio no es
  una Por Emitir editable, está facturada por OC, no tiene la línea del ítem base, esa línea está editada a mano o tiene consumo, o
  las líneas no llegan al fin del ítem; multimoneda con tramo previo. Tampoco en upsell de precio ni en renegociación (cantidad y
  precio a la vez): quedan como estaban (pendiente D4 del roadmap).
- El ítem de ajuste (UPSELL +1 × 871,20) se sigue creando para el historial, el MRR y el devengo; solo deja de tener línea propia.
- **Vista previa** (front): el ajuste se lista en "Ajustes de productos del contrato" (ya no en "Se agregan") con la marca
  **Cambio en factura** (al pasar el cursor dice en cuántas facturas se actualizó la línea); en "Facturas afectadas" la línea lleva
  la marca "Cambia" con el antes tachado (44 × 968,00 − 10 % → 45 × 968,00 − 10 %).

Facturas por emitir que hoy tienen la línea aparte de un upsell (producción, 23-11): 107 (SimpliRoute 74 en 26 contratos, Hanka 20,
TiMining 13). No se tocan: se juntan la próxima vez que cambie la cantidad de ese producto.

## Verificación

Caso real con el código nuevo (producción en solo lectura, `START TRANSACTION READ ONLY … ROLLBACK`, solo vista previa, sin confirmar):

| Pedido | Resultado |
|---|---|
| Lista 968 + descuento 10 (lo que envía el front), desde el 1 dic | UPSELL +1 × 871,20 · MRR 49.310,23 → 50.181,43 · factura 1 dic y siguientes: PATHFINDER+ **45 × 968 − 10 % = 39.204,00** en una sola línea (neto 49.310,23 → 50.181,43) |
| El mismo pedido desde el 15 dic (mitad de un período por emitir) | Enero en adelante: 45 × 968 − 10 %; el tramo 15–31 dic (1 × 477,75) va como línea propia en la factura de enero |
| El mismo pedido desde el 15 nov (noviembre ya emitido) | Diciembre en adelante: 45 × 968 − 10 %; el tramo 15–30 nov (1 × 464,64) va como línea propia en la factura de diciembre |
| Neto 871,20 + descuento 0 | Igual: UPSELL +1 × 871,20 |
| Neto 871,20 sin descuento (el pedido del bug) | 400 `discount_value_required` |
| Neto 871,20 + descuento 10 | DOWNSELL −3.049,20, **bloqueado** por `quote_direction_mismatch` |

CTR-2026-223 no existe en QA (23-11): el caso real se verificó contra producción en solo lectura. El cambio no se aplicó: lo hace la
usuaria.

Tests: `contract-changes.spec.ts` ("item_change sobre un ítem con descuento %"), `contract-modifications-b2.spec.ts` (cambio
programado con descuento), `contract-issued-compensation.spec.ts` (ajustado: el pedido lleva el descuento). Front:
`cambios.test.ts` y `desde-cotizacion.test.ts`.

## Impacto (producción, solo lectura, 23-11)

| Qué | Cuántos |
|---|---|
| Ítems recurrentes vivos con descuento %, modo mensual (los expuestos al bug) | 72 en 50 contratos (SimpliRoute 58 en 42, Hanka 8 en 7, uPlanner 6 en 1) |
| Ítems vivos con descuento "Monto fijo" / con valor sin tipo | 2 (uPlanner, anual) / 2 (SimpliRoute) |
| Ajustes (UPSELL / DOWNSELL con ítem base) creados desde el switch | 27 |
| De esos, sobre un ítem base con descuento % | 4, todos de Hanka (demo), con montos correctos |
| Cambios de clientes reales registrados con el descuento doble | **0** |

Quién usa lo que cambió: `planItemChange` lo llaman el cambio manual (`POST /contracts/:id/changes` y su vista previa), los cambios
programados y la renovación automática (`contract-scheduled-changes.service.ts`, `contract-bulk-changes.service.ts`). No hay otro
cliente que arme `item_change`. No se migra ni se corrige ningún dato.

## Hallazgos aparte (sin corregir)

- **S02762 (SimpliRoute), 20-11 20:05**: la cotización de upsell `006RO00000fHtYLYA0` (+1 × 880) quedó registrada como DOWNSELL
  −2 × 880 (MRR −1.760). El ítem no tiene descuento: es otra causa. Un minuto antes se aplicó un upsell +3 al mismo producto
  (79 → 82) y el pedido llevó total 80 (79 + 1): el panel habría calculado sobre la cantidad anterior al cambio previo (hipótesis,
  sin confirmar). A las 20:08 hay otro upsell +3. Con `quote_direction_mismatch` ese pedido se habría bloqueado; la causa de fondo
  queda pendiente (roadmap, D2). No se tocó ningún dato.
- **Fin del contrato en la vista previa**: todo cambio que toca ítems recalcula `contract_end_date` con la regla vigente (mayor fin de
  los recurrentes vivos, `latestContractEnd`). En CTR-2026-223 da 2027-08-31 porque MODULO (11 × 375, Anual, 2027-01-01 →
  2027-12-31) está guardado como **no recurrente**; el 2028-04-30 guardado no corresponde a ningún ítem. Hay 93 contratos vigentes
  con el fin guardado distinto al de la regla (SimpliRoute 51, uPlanner 22, TiMining 19, Lenosoft 1): al primer cambio de ítems, su
  fin pasa al de la regla. Queda por decidir (roadmap, D3).
