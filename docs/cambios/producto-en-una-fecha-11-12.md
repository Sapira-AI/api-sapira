# El producto en una fecha: reajustes, renovación e ítems terminados (11-12)

Origen: soporte SimpliRoute del 02-12 (reajustes y modelos de precio) y la corrida del job de las 05:30 del 11-12.
Primera entrega corta, aprobada por Domi el 11-12. Sin cambios de esquema ni de datos.

## La causa común

Un producto de un contrato no es una fila: es varias. Cada renovación crea un ítem nuevo (`renews_item_id` /
`renewed_by_item_id`) y cada ajuste de precio o cantidad, un ítem de diferencia (`related_item_id`). Cada pantalla y cada
servicio decidía por su cuenta **cuál de esas filas representa al producto en una fecha**, y cada uno respondía distinto:

| Quién preguntaba | Qué respondía | Consecuencia |
|---|---|---|
| La línea única de un aumento (`quantityUpsellMerge`) | "Todas las Por Emitir del grupo", incluidas las del ítem de la renovación | No encontraba "una línea del ítem por factura" y el aumento entraba como línea aparte |
| El inicio de período (`nextPeriodStart`) | Nunca el primer período del ítem | Un cambio que parte el mismo día que el ítem dejaba ese período como "tramo previo", en línea aparte |
| El MRR del evento | Sumaba el ítem vigente y el de su renovación | El aumento del producto se contaba dos veces |
| "Aplica a" de un cambio programado (front) | El ítem que factura hoy | La API respondía 400 "ya fue renovado: pacta sobre el ítem de la renovación" |
| El lote y el reajuste de todo el contrato | Cualquier ítem recurrente sin baja | Un ítem terminado sin renovar recibía un cambio "al renovar" que nunca se aplica, o tumbaba el reajuste entero |

## La función única

`productLineAt(items, itemId, date)` en `src/modules/contracts/contract-items.ts`. Desde **cualquier** fila del producto
(el ítem, uno de sus ajustes o el de su renovación) responde:

| Campo | Qué es |
|---|---|
| `item` | El ítem base del tramo vigente en la fecha (antes del primer tramo, el primero) |
| `item_ids` | Ese ítem y sus ajustes: solo el tramo, no los de otros años |
| `chain_ids` | Los ítems base de toda la cadena de renovaciones, en orden |
| `head_item_id` | El último tramo: donde se guarda un cambio programado |
| `start_date` / `end_date` | Vigencia del tramo |
| `ended` | El último tramo terminó antes de la fecha, sin renovación ni baja registrada |

La cadena se arma con el vínculo de cualquiera de los dos lados (hay datos anteriores con uno solo). Otra madre del mismo
producto, sin vínculo, es otro producto.

**No calcula** cantidad, precio ni MRR: eso sigue en `buildItemGroups` y `currentListPrice`. La función nace solo en los
cinco puntos de esta entrega; el resto de los módulos migra después, cada uno con su plan.

## Los cinco puntos

### A · El primer período de un ítem

Caso: CTR-2026-193 y CTR-2026-194 (job del 11-12). Un +15 % desde el inicio de la renovación (o de un ítem nuevo) dejaba el
primer período como línea aparte.

- `billing-engine.ts`: `periodStartOnOrAfter` (incluye el primer período del ítem). `nextPeriodStart` no cambia.
- `contract-changes.ts`: `quantityUpsellMerge` la usa; en rebajas y en ítems con modelo de precio, "desde el próximo
  período" solo se corre cuando la fecha es el inicio del ítem y ese primer período no está emitido.

### B · Producto renovado y todavía vigente

Caso: el mismo job. Con la renovación ya creada, diciembre lo factura el ítem de 2026 y enero el de 2027.

- El alcance de las líneas se acota al tramo (`segmentEnd`, desde `productLineAt`), tanto en la línea única como en la línea
  neta. Cada ítem reescribe sus propias facturas en su pasada.
- El MRR del evento cuenta el producto una vez (`mrrCounted`).
- De paso corrige **P5 del roadmap** (16-11): una rebaja a mano sobre un producto ya renovado quitaba las líneas de la
  renovación y hacía partir la rebaja de la renovación un período tarde.

### "Aplica a" de un cambio programado

- `scheduled-change-rows.ts`: `pactItemOf` lleva el ítem pedido al último tramo de su cadena. Lo usan `create`, `update` y
  la vista previa (`contract-scheduled-changes.service.ts`). El error "ya fue renovado" queda solo como defensa.
- `buildItemGroups` expone `pact_item_id` en cada grupo. El front lo manda tal cual (`pactItemId` en `_lib/cambios.ts`).

### Reajuste duplicado

Casos: Aragón CTR-2026-108 (15 % a todo el contrato el 29-11 y otra vez al producto el 01-12) y S06664 (dos cambios iguales
sobre el mismo ítem con dos minutos de diferencia; se aplicaron los dos).

- `scheduled-changes.ts`: `appliedTwinOf` + bloqueo `duplicate_pact_same_group` dentro de `pactApplication`. Por estar ahí
  rige en **Aplicar**, en su vista previa, en la vista previa antes de guardar y en el **job de las 05:30**
  (`ContractRenewalsService.flagDueForHolding` → `scheduledChanges.apply`).
- Duplicado = otro cambio **aplicado**, del mismo tipo, mismo valor y misma fecha, que alcanzó al mismo producto (su cadena
  de renovaciones). Un cambio de todo el contrato alcanza los ítems de su evento (`applied_item_ids`, leído de
  `contract_lifecycle_events.items_affected`); sin ese dato, a todos.
- Cambio a un producto, o a todo el contrato con todos ya cubiertos → se bloquea. Cambio a todo el contrato con algunos
  cubiertos → esos quedan fuera y el resto se ajusta.
- No cuentan: los revertidos o cancelados, los de "al renovar" y los que se repiten cada N meses en otra fecha.
- En el lote (`contract-bulk-changes.service.ts`): el contrato se omite con "Ya se le aplicó este mismo cambio (mismo tipo,
  valor y fecha)".

### Ítems terminados sin renovar

Caso: S07273 (lote del 01-12): dos PATHFINDER+ terminados el 31-08 sin renovación ni baja recibieron un cambio "al renovar".

- Terminado = `productLineAt(...).ended` medido **a hoy** (no a la fecha del cambio: un ítem que termina antes de esa
  fecha pero todavía corre sigue esperando su renovación, como siempre).
- `pactApplication`: bloqueo `item_ended` si el cambio es de ese producto o no queda ninguno vigente; en un cambio de todo
  el contrato, los terminados quedan fuera y el resto se ajusta. Antes el contrato entero fallaba con 400.
- Lote: los terminados quedan fuera, `items_ended` los cuenta y la fila lo avisa; si no queda ninguno, el contrato se omite
  con el motivo.

**Corrección del mismo día (pruebas de soporte en producción, v0.0.179):** el control no regía para los cambios "en la
renovación" (`on_renewal`). `pactApplication` salía por ese camino antes de llegar a él, y la simulación de la entrega solo
había probado "desde un mes". En S07273 la vista previa del cambio de todo el contrato renovaba hacia atrás los dos ítems
terminados (desde el 01-09-2026, factura de puesta al día de MXN 43.904,61 y +5.270,76 de MRR), y el lote avisaba "queda
fuera" y en la misma fila los renovaba (mensual 2.226,40 → 7.497,16).

- El control de terminados se evalúa antes del camino `on_renewal`: en un cambio de todo el contrato la renovación lleva
  solo los ítems vigentes; si el cambio es de un solo producto terminado, o todos terminaron, bloqueo `item_ended` con
  "aplicar este cambio lo renovaría hacia atrás" y el paso siguiente "Renueva el producto desde Renovar (este cambio se
  aplica en ese mismo paso) o registra su baja" (decisión de Domi 11-12: con bloqueo).
- La renovación a mano de un producto vencido no cambia: `planRenewal` sigue tomando sus pactos `on_renewal` en el mismo acto.
- El lote no cambia de lógica: su fila toma la vista previa ya corregida (S07273: 2.226,40 → 2.560,36, sin el aviso de
  renovación hacia atrás).
- No pasan por `pactApplication` con este tipo de cambio: el job de las 05:30 (solo `on_date` y `every_n_months`) ni la
  renovación automática.
- Impacto (producción, solo lectura, 11-12): 3 cambios `on_renewal` pendientes; 2 de SimpliRoute sobre un producto
  terminado (S08540, terminó el 30-11; S02762, terminó el 20-10; +15 %): "Aplicar" ahora muestra el bloqueo y se renuevan
  desde Renovar. Contratos activos con ítems terminados sin renovar: 15, 15, 7 y 2 por holding (39).
- Tests: `contract-product-line.spec.ts` (cuatro casos de "en la renovación") y `contract-bulk-changes.service.spec.ts`
  (la fila del lote).

## Contrato de la API (solo agrega)

| Dónde | Campo o código | Qué es |
|---|---|---|
| `GET /contracts/:id/items` → `groups[]` | `pact_item_id` | Ítem donde se guarda un cambio programado del producto |
| Cambios programados (lectura) | `applied_item_ids` | Ítems que alcanzó el cambio al aplicarse (del evento) |
| Lote · vista previa (`data[]`) | `items_ended` | Ítems terminados sin renovar que quedaron fuera |
| Lote · `skip_reason` | "Ya se le aplicó este mismo cambio (mismo tipo, valor y fecha)" | Motivo nuevo |
| Aplicar / vista previa · `blockers[].code` | `duplicate_pact_same_group` | El mismo cambio ya se aplicó a ese producto |
| Aplicar / vista previa · `blockers[].code` | `item_ended` | El producto terminó y no se renovó |
| `POST/PATCH …/scheduled-changes` | `contract_item_id` | Acepta el ítem que factura hoy: se guarda en el de su renovación |

El front viejo no usa estos endpoints. Ningún campo cambia de forma ni se quita.

## Decisiones tomadas en el camino (confirmadas por Domi el 11-12)

1. **Duplicado es idéntico**: mismo tipo, valor y fecha. Un 10 % y un 15 % el mismo día sobre el mismo producto no se
   bloquean.
2. **Terminado se mide a hoy**, no a la fecha del cambio.
3. Un cambio de **todo el contrato** salta los productos ya cubiertos o terminados y se aplica al resto (no se bloquea
   completo).

## Impacto

**Quién más lo usa.** `quantityUpsellMerge` y el alcance de la línea neta son de `planItemChange`: todo cambio de precio o
cantidad (a mano, desde cotización, programado, en lote, renovación con cambios). `pactApplication` la usan Aplicar, las
tres vistas previas, el lote y el job. `buildItemGroups` alimenta la pestaña Ítems, los formularios de cambio y la lista;
solo gana un campo. `periodStartOnOrAfter` es nueva y `nextPeriodStart` no se tocó (la siguen usando la fecha por defecto y
el resto del motor).

**Registros reales** (producción, solo lectura, 11-12):

| Holding | Contratos activos | Con producto renovado y vigente | Con ítems terminados sin renovar | Cambios programados pendientes / aplicados |
|---|---|---|---|---|
| SimpliRoute | 498 | 236 (337 ítems) | 7 (11 ítems) | 2 / 272 |
| `49763a7a` | 44 | 2 | 15 | 0 / 0 |
| `05583c6e` | 23 | 1 | 2 | 3 / 2 |
| `f6e3cb81` | 55 | 0 | 15 | 0 / 0 |

Duplicados vivos hoy: ninguno (13 contratos de SimpliRoute tienen dos cambios iguales aplicados, todos sobre productos
distintos: no los toca). Los datos guardados **no se migran ni se corrigen**: el código nuevo rige para lo que se aplique
desde el deploy. Ransa, CCU y Camposur no se tocaron.

**Qué lo verifica.** `contract-product-line.spec.ts` (14 casos reales), `contract-items.spec.ts` (`productLineAt` y
`pact_item_id`), `contract-scheduled-changes.service.spec.ts` ("Aplica a"), `contract-bulk-changes.service.spec.ts`
(terminados y duplicados). API: 265 suites, 4.167 tests en verde. Front: `cambios.test.ts` y
`ModificarContratoDrawer.test.tsx`.

## Simulación sobre contratos reales (solo lectura)

+15 % a todo el contrato desde el 01-12-2026, sobre 12 contratos de SimpliRoute con el producto ya renovado y sin cambios
programados recientes. Código publicado contra el nuevo, misma base.

| Contrato | Antes: líneas aparte · MRR del evento | Después: líneas aparte · MRR del evento | MRR correcto |
|---|---|---|---|
| CTR-2026-03 | 1 · 210,28 | 0 · 210,28 | 210,28 |
| CTR-2026-101 | 1 · 2,08 | 0 · 2,08 | 2,08 |
| CTR-2026-106 | 2 · 10,20 | 0 · 5,10 | 5,10 |
| CTR-2026-11 | 4 · 6,44 | 0 · 3,22 | 3,22 |
| CTR-2026-114 | 2 · 0,72 | 0 · 0,36 | 0,36 |
| CTR-2026-117 | 1 (+1 factura nueva) · 56,00 | 0 · 28,00 | 28,00 |
| CTR-2026-118 | 4 · 1,88 | 0 · 0,94 | 0,94 |
| CTR-2026-119 | 2 · 0,30 | 0 · 0,15 | 0,15 |
| CTR-2026-121 | 4 · 2,08 | 0 · 1,04 | 1,04 |
| CTR-2026-109-EntelExp | 12 facturas nuevas · 8,40 | 12 facturas nuevas · 3,00 | 3,00 |
| CTR-2026-110 | 15 · 577,50 | 15 · 457,50 | 457,50 |
| CTR-2026-125-PATH | error | error | — |

Otros dos casos reales: "Aplica a" sobre el ítem vigente de CTR-2026-117 pasó de 400 a una vista previa correcta (13
facturas, MRR +28); el lote sobre S07273 pasó de 3 ítems (dos terminados) o contrato omitido a 1 ítem con 2 terminados
avisados.

## Lo que la simulación dejó a la vista y no se tocó

| Caso | Qué pasa (igual antes y después) | Estado |
|---|---|---|
| CTR-2026-110 | Sus facturas van dentro de unificadas por emitir: el aumento sigue entrando como línea aparte y pide confirmar la resincronización | Sin diagnosticar a fondo; va con los aumentos en línea aparte del job del 11-12 |
| CTR-2026-125-PATH | Un producto en 0 (WATCHTOWER) hace fallar el reajuste de todo el contrato: "no cambia el mensual (0,00)". 2 contratos activos de SimpliRoute tienen esta forma | Propuesta: saltar los ítems en 0 en un cambio de todo el contrato |
| CTR-2026-109-EntelExp | El ítem de la renovación 2027 no tiene facturas por emitir: el reajuste crea 12 facturas solo con la diferencia | Dato a revisar con soporte |
| CTR-2026-110 (desde el 01-01-2027) | "Agentes AI" termina el 31-12 sin renovación: el cambio de todo el contrato no se aplica hasta renovarlo o registrar su baja | Por diseño (decisión 2) |
| Cambio a un producto con modelo de precio | Responde "no cambia el mensual": el valor sale de su tarifa | P3 del roadmap |

Fuera de esta entrega (sin construir): la pantalla de la rebaja de dos meses (pendiente de aclarar con Domi), reversión con
renovación o facturas emitidas, borradores del ERP, consumo, filtros y "Aplicar y confirmar ahora" desde el lote.
