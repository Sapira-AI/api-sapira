# Reajuste programado: base del % y línea única en la factura (29-11)

Origen: soporte SimpliRoute del 29-11, **Aragón CTR-2026-108**. Es la parte de la API de la entrega 2 del cambio de precio o cantidad
(sigue a [`tipo-de-ajuste-29-11.md`](./tipo-de-ajuste-29-11.md)) y cierra el pendiente D4 del roadmap.

## El caso

Cambio programado de 15 % para el 01-12-2026, redondeo a 2 decimales, sobre PATHFINDER+ 6 × 1,056 UF al mes (factura anual, mensual
guardado 6,34). El job lo aplicó el 28-11.

| | Quedó | Debía ser |
|---|---|---|
| Unitario nuevo | 1,22 | 1,21 |
| Ajuste | UPSELL 6 × 0,163333 · MRR +0,98 | UPSELL 6 × 0,153333 · MRR +0,92 |
| Por Emitir del 01-12 | Dos líneas con la misma glosa: 6 × 12,672 = 76,032 y 6 × 1,959996 = 11,76 → 87,79 UF | Una línea: 6 × 14,52 = 87,12 UF |

Dos defectos distintos:

1. **La base del % era MRR ÷ cantidad.** El MRR guardado va a 2 decimales: 6,34 ÷ 6 = 1,056667 y × 1,15 = 1,2152 → 1,22. Sobre el
   unitario del ítem, 1,056 × 1,15 = 1,2144 → 1,21.
2. **El ajuste entraba como línea aparte** en la factura (línea propia por defecto, S3-14).

## La regla

**El precio vigente de un producto es un dato** (Domi 29-11): el unitario de lista y el descuento % que dejó el último ajuste que tocó
el precio (`resulting_unit_price`, `resulting_discount_pct`) o, si ninguno lo tocó, los del ítem. Es la base de todo cálculo sobre el
precio. MRR ÷ cantidad queda como último recurso, solo cuando ese dato no reproduce el MRR del producto (ajustes anteriores a la marca,
o unidades sumadas a otro precio).

**Línea única:** todo aumento sobre un producto del contrato —cantidad, precio o los dos; a mano, desde cotización, programado o en
lote— actualiza la línea del producto en las Por Emitir. El ítem de ajuste se sigue creando (historial, MRR, devengo), marcado con
`adjustment_kind` y su precio resultante, sin línea propia. La línea aparte queda para los días que no caben en una línea que se pueda
reescribir (el resto de un período ya emitido o ya empezado, prorrateado) y como opción explícita del pedido (`net_line: false`).

## Qué cambió (`src/modules/contracts/`, sin cambios de esquema)

- `contract-changes.ts` → `currentListPrice(items, item, group, asOf)`: devuelve `{ unit, pct, explicit }`. Holgura para aceptar el
  dato: medio centavo por ítem del producto (cada uno guarda su mensual a 2 decimales).
- **Base del cálculo** con `currentListPrice` en los tres lugares que dividían el MRR:
  - `scheduled-changes.ts` → `pactApplication`: `percent_uplift`, `index` y el unitario que viaja en un cambio de cantidad.
    `roundPactUnit` se aplica una vez, sobre el resultado. El descuento del pedido es el vigente.
  - `planRenewal`: el valor con que nace el RENEWAL cuando absorbe ajustes.
  - `planReterm` (cambio de frecuencia o plazo): dividía siempre, también sin ajustes.
- **Línea única** en `planItemChange`: la actualización de la línea que existía para el upsell de cantidad (`quantityUpsellMerge`, 23-11)
  vale ahora para todo UPSELL. Mismos resguardos: si alguna factura del producto desde el cambio no es una Por Emitir editable, está
  facturada por OC, no tiene la línea del ítem, esa línea está editada a mano o tiene consumo, o las líneas no llegan al fin del ítem,
  el cambio va con línea propia como antes (no se pierde cobro). Multimoneda con tramo previo: igual.
- **Subtotal de la línea actualizada** = `round2(cantidad × unitario × (1 − descuento) × meses)`, como el motor de facturas. Antes salía
  del mensual redondeado por los meses (6,34 × 12 = 76,08 contra 6 × 12,672 = 76,03).
- **Revertir un cambio programado** (`planScheduledChangeRevert`): reconoce el ajuste fundido en la línea del producto, también en la
  forma mixta (un tramo con línea propia y los períodos siguientes con línea única), y rehace las líneas del producto desde el inicio
  del ajuste. Los ajustes con línea propia (los aplicados hasta el 29-11) se revierten como siempre.
- Las bajas (DOWNSELL) no cambian: ya reescribían la línea.

## Verificación

- `contract-modifications-b2.spec.ts` → "reajuste programado: base del % y línea única": el caso con los cuatro redondeos (`unit_2`
  1,21 · `unit_0` 1 · `monthly_0` 1,166667 · `none` 1,2144), con descuento %, con un ajuste de precio anterior marcado, con uno sin
  marca (cae a MRR ÷ cantidad), cambio programado de cantidad y renovación con ajuste absorbido.
- `contract-changes.spec.ts` → banco de casuísticas, "línea única en las facturas por emitir": cantidad, precio y ambos desde el inicio
  de un período; precio con el período ya emitido (línea única en los siguientes y los días emitidos prorrateados en una línea aparte);
  línea editada a mano (va aparte). "aumento de precio… con `net_line: false` va aparte".
- `contract-scheduled-change-revert.spec.ts`: reversión de un ajuste con línea única antes de que parta el período, con el período ya
  empezado y en forma mixta; la reversión de la forma con línea propia sigue cubierta.

**Aragón con datos reales** (producción en solo lectura, sin aplicar): revertir el reajuste no tiene bloqueos y deja la Por Emitir del
01-12 en 76,03; volver a aplicarlo con este código da pedido `unit_price: 1,21`, UPSELL 6 × 0,153333 marcado `price` con precio
resultante 1,21, **una línea 6 × 14,52 = 87,12** y MRR 6,34 → 7,26.

## Impacto

- **Quién usa lo que cambió**: `pactApplication` (job de cambios programados, aplicación manual y en lote), `planRenewal` (renovación
  manual y automática), `planReterm` y `planItemChange` (todo cambio de precio o cantidad). La vista previa y la confirmación usan el
  mismo plan.
- **Datos**: no se migra nada. Los reajustes ya aplicados quedan como están; el único por fecha aplicado en producción es Aragón
  (lectura del 29-11). Cambios programados vigentes: SimpliRoute 7 de 15 % en la renovación y 1 de cantidad (01-01-2027); Hanka 3.
- **Aragón**: no se corrige sin OK de Domi. Camino: revertir el cambio aplicado y volver a aplicarlo con este código. ⚠️ El contrato
  tiene emisión automática: la Por Emitir del 01-12 sale ese día con 87,79 UF si no se corrige antes.
- **Facturas por emitir que hoy tienen la línea aparte** de un ajuste anterior: no se tocan; se juntan la próxima vez que cambie ese
  producto.
- **Docs**: este documento, el roadmap (D4 cerrado, D9), la spec de modificaciones, el README de contratos del front y el centro de
  ayuda (modificar un contrato; renovar y programar cambios).
