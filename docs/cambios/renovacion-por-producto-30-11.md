# La renovación se decide por producto: ajustes absorbidos por vínculo y conteo sin ajustes (30-11)

Origen: soporte SimpliRoute del 30-11, **Aragón CTR-2026-108**. La ficha "Renovación" del Contrato 360 decía "Parcial · 1 de 2 ítems —
El resto se renueva a mano" en un contrato de renovación automática: PATHFINDER+ 6 × 1,056 con renovación automática y su ajuste de
precio (reajuste del 15 %, 6 × 0,153333, precio resultante 1,21) sin la marca. Era el pendiente D11 del roadmap.

Construido el 30-11 y desplegado en QA y en producción el mismo día (API v0.0.177, front v0.1.114). Sin cambios de esquema ni de datos.

## La regla

**La renovación se decide por producto, no por ítem.** Un ajuste de aumento (UPSELL con ítem relacionado) no se renueva por su cuenta:
lo absorbe la renovación de su producto, que nace al valor vigente. Por eso:

- La marca `contract_items.auto_renew` **no se lee ni se escribe en los ajustes**. Nacen con ella apagada o heredada según el camino
  (cambio de precio o cantidad, renovación con precio nuevo, cotización) y eso ya no importa.
- "Automática / Parcial / Manual" cuenta **productos**.

Una sola definición, en código y en SQL: `isProductAdjustment` y `productAdjustmentSql` (`src/modules/contracts/contract-items.ts`).
Un UPSELL sin ítem relacionado es un producto nuevo y sí cuenta. Los ajustes de baja (DOWNSELL, CHURN) ya quedaban fuera por categoría.

## Lo que se encontró al verificar (producción, solo lectura)

Se simuló la renovación (el mismo cambio `renewal` que arma el job) de los **69 productos vivos con ajustes vivos**:

| Resultado con el código anterior | Productos |
|---|---|
| Renuevan al valor vigente (Aragón: 6 × 1,21 = 7,26 UF) | 59 |
| Al valor vigente más el reajuste pactado "en la renovación" | 2 |
| **Pierden valor** | 8 |

Los 8 tienen lo mismo: un ajuste con **otra cuenta u otro nombre** que su ítem. `planRenewal` elegía los ajustes a absorber por su vínculo
(`related_item_id`), pero calculaba el valor con `buildItemGroups(…)[0]`, que agrupa por nombre y cuenta: el ajuste caía en otro grupo,
quedaba marcado como absorbido y su valor no entraba en el RENEWAL (o entraba solo el del ajuste, hasta con mensual negativo).

| Contrato | Caso | Qué pasaba al renovar |
|---|---|---|
| SimpliRoute CTR-2026-61 | Upsell 30 × 155.800 COP con cuenta "Panama y Barbados" colgado del producto de la cuenta "Colombia" (creado desde cotización el 25-08; la cuenta se corrigió a mano el 06-11). Renovación automática, vence 31-12-2026 | −4.674.000 COP al mes |
| SimpliRoute CTR-2026-204 | Tres upsells de WSP PRO sin cuenta colgados de un producto con cuenta. Renovación manual, vence 31-07-2027 | −20.423,09 al mes |
| Holding demo: CTR-2026-003, CTR-2026-006, CTR-2026-007, CTR-2025-001, CTR-2025-004, CTR-2025-006 | Ajustes con nombre "… (Upselling)" / "… (Downsell)" | Montos mal; cuatro con mensual negativo |

Aparte, con el mismo origen pero sin diferencia de monto: SimpliRoute CTR-2026-55 tiene 6 unidades bonificadas a precio 0 con cuenta
"… - Bonificadas" colgadas del producto de otra cuenta (renovación automática, vence 31-12-2026); se renovaba sin esas 6 unidades.

Ninguna renovación ya hecha tuvo este problema: no hay nada que reparar hacia atrás.

## Qué cambió

**Motor (`contract-changes.ts`)**

- `planRenewal`: el valor vigente del producto es el ítem más **todos** los ajustes que la renovación absorbe, por su vínculo (se
  valorizan con el nombre y la cuenta del ítem). Si absorbe un ajuste registrado con otra cuenta o nombre, la vista previa avisa
  `adjustment_other_account` ("Su valor queda dentro de este producto; si corresponde a otro, corrígelo antes de renovar").
- `billing_conditions.auto_renew` enciende o apaga **productos**; no escribe la marca en los ajustes.

**Conteos por producto**

| Dónde | Archivo |
|---|---|
| Resumen del Contrato 360 (`renewal.auto_renew_items` / `recurring_items`, plazo) | `contract-360.ts` › `summarizeItems`; la consulta suma `related_item_id` (`contract-360.service.ts`) |
| Filtro "Renovación automática" de la lista | `contracts.service.ts` |
| Renovación automática en lote (estado actual, ítems que cambian, fin) | `contract-bulk-changes.service.ts` |
| Job de renovación y alertas de vencimiento | `contract-renewals.service.ts` (ya excluían los ajustes; ahora usan la misma definición) |

Los nombres de los campos del contrato con el front no cambian (`auto_renew_items`, `recurring_items`, `items_on`, `items_total`,
`items_to_change`): ahora cuentan productos.

**Front (`front-sapira`)**: ficha Renovación ("Parcial · 1 de 2 productos"), etapa de vencimiento (`expiryRenewal`), renovación automática
en lote, interruptor de Modificar facturación › Condiciones (`autoRenewProducts`) y la pestaña Ítems (la leyenda "Renovación automática"
no se muestra en un ajuste).

## Después del cambio

- Simulación de los 69 productos: **69 renuevan al valor vigente** (2 de ellos con su reajuste pactado). CTR-2026-61 completo:
  55.079.612 COP antes y después.
- Etiqueta del 360 en SimpliRoute: de los 19 contratos "Parcial" de hoy, **12 pasan a "Automática"**, **3 a "Manual"** (S07742, S04151,
  S04170: solo el ajuste tenía la marca y el producto no se renueva solo) y 4 siguen "Parcial" (tienen productos con y sin).

## Lo que no resuelve el código

Desplegado en QA y en producción el 30-11 (API v0.0.177, front v0.1.114), antes del job de renovación del 01-12: las renovaciones de fin
de año ya corren con este código.

- **CTR-2026-61 no queda resuelto con el fix.** El valor ya no se pierde del contrato (el producto de Colombia se renueva como
  383,47 × 133.493,24 y el mensual queda en 55.079.612 COP), pero ese producto **se cobra por consumo** (Por unidad, 131.600 por
  vehículo): al registrar el consumo de cada mes la factura sale consumo × 131.600 y los 30 vehículos de "Panama y Barbados" no se cobran.
  La salida limpia es colgar el ajuste del producto de su cuenta antes de la renovación (sale 40 × 155.800 y Colombia no cambia); si no,
  soporte corrige después las dos cosas (Colombia a 353,47 × 131.600 y +30 × 155.800 en Panamá desde el 01-01-2027), antes de la factura
  de enero (se emite el 01-02-2027). Roadmap, bloque 13, S3.
- **Regla general pendiente (S10 del roadmap):** un ajuste de monto fijo absorbido por un producto por consumo entra al mensual pero no a la factura.
  Hoy solo CTR-2026-61 lo tiene.
- CTR-2026-55 se renueva con las 6 unidades bonificadas dentro del producto: 14 × 11,257143 = 157,60, el mismo monto que 8 × 19,70.
- Con el fix, un ajuste de otra cuenta queda **dentro del producto del que cuelga** (decisión de Domi 30-11: que nunca se pierda valor).
  Si pertenece a otro producto, hay que corregir el dato: hoy la pantalla no permite mover un ajuste a otro producto, y corregir la cuenta
  de un ajuste no cambia de qué producto cuelga (así se llegó al caso de CTR-2026-61). Pendiente en el roadmap, bloque 13.
- Un producto con rebaja total (valor vigente 0) se renueva con mensual 0: S07723 FORCEFIELD (vence 31-12-2026) y S04620 MODULO. Pendiente.

## Tests

- `contract-changes.spec.ts` → "renovación por producto: absorbe los ajustes del ítem aunque no tengan la marca…": Aragón (precio),
  cantidad, baja de cantidad (no revive unidades), precio y cantidad con baja posterior, ajuste con otra cuenta (valor conservado y
  aviso) y con otro nombre (nunca negativo).
- `contract-360.spec.ts` → "la renovación se cuenta por producto".
- `contract-pause-renewal.spec.ts` → "enciende o apaga productos".
- `contract-bulk-changes.service.spec.ts` → los cuatro conteos excluyen ajustes.
- Front: `contrato-360.test.ts`, `cambios.test.ts`, `ModificarContratoDrawer.test.tsx`, `CambiosEnLote.test.tsx`.

## Impacto

- **Quién más lo usa**: `summarizeItems` solo lo usa el resumen del 360. `planRenewal` lo usan la renovación manual, el job
  (`renewAutomatically`) y la confirmación de una propuesta; el cambio de frecuencia o plazo tiene su propio corte y no pasa por ahí. El
  resto de los usos de `buildItemGroups` busca el grupo que contiene al ítem y no cambia.
- **Registros reales**: no se migra nada. La marca guardada en los ajustes se deja como está (9 con la marca encendida en SimpliRoute);
  simplemente no se lee.
- **Qué lo verifica**: los tests de arriba y la simulación de solo lectura sobre los 69 productos.

## 16-12 · El producto y su ajuste en el mismo pedido (soporte, Ofiplan S07229)

Renovar a mano un producto junto con su ajuste vigente cobraba el aumento dos veces: el producto se renovaba al valor que ya lo incluye y
el ajuste, además, por separado (factura del 25-01-2027 en 9.522,33 MXN en vez de 8.535,10). La renovación automática y los cambios
programados no lo hacían, porque dejan fuera los ajustes.

- **API (`planRenewal`)**: `adjustmentsInsideRenewal` reconoce los ajustes cuyo producto va en el mismo pedido y los absorbe. No se renuevan
  aparte, en cualquier orden, y la vista previa lo avisa con `adjustment_inside_renewal`. Un ajuste se sigue renovando solo si su producto
  no va en el pedido o si termina antes que él (con el producto ya renovado, ver 18-12).
- **Front (`_lib/cambios.ts`)**: `renewableItems` no lista ni preselecciona un aumento que su producto incluye; la fila del producto dice
  "Incluye su ajuste…" (`includedAdjustments`).
- **"Precio nuevo" (`priceAtRenewal`)**: la fila parte del ítem más los ajustes que su renovación incluye, aunque aún no empiecen, con la
  misma regla de `planRenewal` (`currentListPrice`). Antes salía del producto a hoy y confirmar sin cambiar nada registraba una rebaja.
  Si cambia la regla en la API, cambia también ahí.
- **Verificación**: simulación en solo lectura sobre los 272 contratos expuestos. Producto + ajuste da lo mismo que solo el producto en
  todos, y "Precio nuevo" sin cambios no crea ningún ajuste (antes lo creaba en 218).

## 18-12 · El producto ya se renovó y la renovación ya trae el ajuste (soporte, SimpliRoute S07024)

Segundo camino del mismo cobro doble, que el arreglo del 16-12 no cubría. Cuando un cambio de precio o cantidad llega con el producto ya
renovado y todavía vigente, `planItemChange` lo aplica en lo que queda del período y también en la renovación (aviso `renewed_item_change`).
El ajuste del período que termina queda sin `renewed_by_item_id`, así que Renovar lo ofrecía solo y lo dejaba marcado: al confirmarlo nacía
otro ajuste desde el inicio de la renovación, que ya lo trae. En S07024 la factura del 25-01-2027 pasaba de 17.561,84 a 19.852,52.

- **Regla**: un ajuste cuyo producto ya se renovó y que termina el mismo día que él no se renueva aparte. Uno que termina después que su
  producto ya renovado se sigue renovando solo: ese tramo no lo cubre la renovación.
- **API (`planRenewal`)**: `renewedProductOf` lo reconoce y el pedido se bloquea con `adjustment_product_already_renewed` ("… ya se renovó
  desde el …: su ajuste termina con él y no se renueva aparte"; siguiente paso: cambiarlo en la renovación del producto).
- **Front (`_lib/cambios.ts`)**: `carriedByRenewal` lo saca de `renewableItems`, así que no se lista ni se preselecciona.
- **Fila de Renovar (`renewalValue`)**: muestra cantidad × precio y mensual con los ajustes incluidos (14 × 1.012, no 14 × 880), los mismos
  de que parte "Precio nuevo" y con que la API crea la renovación.
- **Quién más lo usa**: la renovación automática y la masiva dejan fuera los ajustes (`productAdjustmentSql`) y un cambio programado "en la
  renovación" apunta al producto, no al ajuste: ninguno llega al bloqueo. `renewableItems` alimenta el formulario Renovar y su preselección
  (`suggestedRenewalIds`, `valuesForIntent`).
- **Registros reales** (producción, solo lectura, 18-12): 26 ajustes vivos con el producto ya renovado. 23 terminan con su producto (21
  aumentos que la pantalla ofrecía y 2 rebajas que nunca ofreció) y en los 23 la renovación ya trae el valor: 22 con un ajuste igual en la
  renovación y S07273 dentro del precio. 3 terminan después (CAR-01, SOD-01, CTR-2025-007) y se siguen ofreciendo. Ningún caso guardado:
  no se migra nada.
- **Qué lo verifica**: `contract-changes.spec.ts` (S07024 con sus cifras: bloqueo, la renovación con su ajuste se renueva como un solo
  producto, el que termina después se renueva solo), `cambios.test.ts` y `ModificarContratoDrawer.test.tsx`.
