# Upsell en un contrato secundario con un período dentro de una unificada emitida (30-11)

Origen: soporte SimpliRoute del 30-11, **Reutter CTR-2026-173** (contrato secundario de una unificación; principal CTR-2026-173-WSP).
Cotización de upsell `006RO00000fb9zBYAQ`: +2 PATHFINDER+ desde el 22-10-2026, "en la próxima factura". La vista previa bloqueaba con
"La factura unificada FAC 028436 ya se emitió e incluye líneas de los ítems afectados desde el 2026-10-22", aunque el cambio no toca esa
factura: octubre queda como está y la diferencia se cobra prorrateada en una factura por emitir (regla del 28-10,
[`upsell-dentro-de-periodo-emitido.md`](./upsell-dentro-de-periodo-emitido.md)).

Construido el 30-11 y desplegado en QA y en producción el mismo día (API v0.0.177). Sin cambios de esquema ni de datos. No se aplicó el cambio en CTR-2026-173: lo hace la usuaria después
del deploy.

## La causa

En un contrato **secundario**, la factura de origen de una unificada queda `Por Emitir` e inactiva (`consolidated_into_invoice_id`), también
cuando la unificada ya se emitió. `planItemChange` medía "lo ya emitido" del producto solo con facturas emitidas del contrato (`isIssued`),
así que para el upsell octubre no estaba emitido:

1. no entraba al camino "upsell dentro de un período emitido" (aviso `upsell_within_issued_period`), y
2. pedía revisar unificadas desde la fecha efectiva (22-10), donde `assertNoUnified` encontraba el origen de octubre y bloqueaba
   `unified_issued`.

La rebaja no tenía el problema: su frontera (`issuedFrontierOf` → `countsAsIssuedLine`) ya cuenta los orígenes de una unificada emitida.

## Qué cambió (`src/modules/contracts/contract-changes.ts`)

| Punto | Antes | Ahora |
|---|---|---|
| Frontera de lo emitido en un **upsell** | Solo facturas emitidas del contrato | También los orígenes de una unificada emitida (`countsAsIssuedLine`). La rebaja conserva la suya |
| Desde cuándo se revisan las unificadas en un upsell dentro de lo emitido | Desde la fecha efectiva | Desde el día siguiente a lo emitido: la unificada emitida no se toca y no bloquea |
| Proporcional del período emitido con "en la próxima factura" | Factura generada con la fecha del próximo ciclo; solo se sumaba a una Por Emitir del mismo mes con emisión de hoy en adelante | Va a la **primera Por Emitir cuya línea actualiza el mismo cambio** (`Planner.cycleTargets` → `cycleTarget`), aunque su emisión ya haya pasado o esté reprogramada a otro mes |
| Cómo se nombra una unificada sin folio en avisos y bloqueos | Su identificador interno | "por emitir del 2026-11-27" (`unifiedLabel`; el servicio trae `unified_issue_date`) |

`assertNoUnified` **no cambia de criterio**. Para una unificada por emitir sigue mirando la intención (líneas de los ítems desde la fecha):
si solo mirara lo que el planner tocó, el cambio se aplicaría dejando facturas sueltas fuera de una unificada con borrador en el ERP.

## Resultado por escenario

Contrato secundario, octubre en una unificada emitida, upsell desde el 22-10.

| Próxima factura por emitir (noviembre) | Resultado |
|---|---|
| Por Emitir propia | Sin bloqueo. Noviembre y los meses siguientes pasan a la cantidad nueva en su línea; el proporcional 22–31 oct se suma a noviembre |
| En una unificada por emitir **sin** borrador en el ERP | Sin bloqueo. Lo mismo sobre la factura de origen y aviso `unified_resync`: la unificada se actualiza sola al aplicar |
| En una unificada **con** borrador en el ERP | Bloqueo `unified_invoice_in_erp` (solo ese) con el paso: eliminar el borrador y "Restablecer borrador del ERP" |
| Con "Cobrar ahora" | El proporcional va en una factura aparte con la fecha efectiva; el resto igual |

Lo que **sigue bloqueando** con `unified_issued`: un cambio que sí corta lo emitido dentro de una unificada emitida (baja de un ítem,
cambio de frecuencia o plazo, cambio de modelo de precio, pausa, correcciones de fecha). La rebaja no bloquea por esto: rige desde el
próximo período (regla del 28-10) u ofrece compensar (16-11).

## Verificación con el caso real (producción, solo lectura)

Vista previa simulada sobre CTR-2026-173 con el código nuevo, sin escribir nada:

- **Hoy** (la unificada de noviembre tiene borrador en el ERP): un solo bloqueo, `unified_invoice_in_erp`, "La factura unificada por
  emitir del 2026-11-27…". Ya no aparece el bloqueo por FAC 028436.
- **Con el borrador restablecido**: `can_apply` verdadero. Noviembre pasa de 12 a 14 × 1,21 = 16,94 UF y suma el proporcional
  22–31 oct (2 × 0,390323 = 0,78 UF neto, 0,93 con IVA); diciembre queda 14 × 1,21 = 16,94 UF. Aviso de actualización de la unificada.

Antes de aplicar, la usuaria debe eliminar el borrador de noviembre en el ERP y restablecerlo en la unificada (la vista previa se lo pide).

## Tests

`contract-changes.spec.ts` → "upsell en un contrato secundario con un período dentro de una unificada emitida (Reutter CTR-2026-173, 30-11)":
próxima factura y "Cobrar ahora" sin bloqueo y con la emitida intacta; aumento de precio; próxima factura en unificada con borrador en el
ERP; la rebaja no cambia; la baja de un ítem sigue bloqueando; proporcional a una Por Emitir reprogramada a una fecha ya pasada (sin unificadas).

## Impacto

- **Quién más lo usa**: solo `item_change` (a mano, desde cotización, cambios programados y en lote). Baja, pausa, frecuencia, modelo de
  precio y correcciones llaman a `assertNoUnified` con su propia fecha y no cambian. `cycleTargets` solo se llena en el tramo previo de
  un aumento con línea única; el resto de las facturas generadas sigue la regla del mes (`mergeTarget`).
- **Registros reales**: no se migra nada. Al 30-11 hay 21 contratos activos (40 ítems vigentes) en dos holdings con algún origen dentro
  de una unificada emitida: son los que chocaban con el bloqueo al hacer un upsell con fecha pasada.
- **Pendiente relacionado**: agregar un producto (`item_add`) no revisa unificadas; ver el roadmap, bloque 13.
