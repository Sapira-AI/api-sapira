# Avisos "no cuadra" después de un ajuste: conciliador por producto y valor del ajuste (29-11)

Soporte SimpliRoute, Aragón CTR-2026-108. Continuación de
[`reajuste-programado-base-y-linea-unica-29-11.md`](./reajuste-programado-base-y-linea-unica-29-11.md).

## El caso

Domi corrigió el reajuste de Aragón en la aplicación (revertir y volver a aplicar con el código nuevo). La factura quedó bien: una línea
6 × 14,52 = 87,12 UF. Pero el contrato mostraba dos avisos:

1. **"1 factura por emitir no calza con el contrato · Diferencia +UF 11,09 contra el plan".**
2. **"Las facturas del contrato suman CLF 87,12 y el valor total es CLF 87,07 (diferencia de CLF 0,05)".**

Ninguno era un problema de la factura. Eran dos cálculos que no conocían la línea única.

## Causa 1: el conciliador comparaba ítem por ítem

`reconcileDeviation` compara cada línea contra lo que el plan espera **para el ítem de esa línea**. Con la línea única el ajuste no tiene
línea propia: su valor va en la línea del producto. La línea de 87,12 se comparaba con el plan del ítem base (76,03) y daba +11,09.

Lo mismo pasaba desde antes con la **línea neta de una rebaja** (DOWNSELL): la línea del producto baja al valor nuevo y el plan del ítem
base sigue en el valor completo. Medido en producción el 29-11 (solo lectura, SimpliRoute, contratos con ajustes y facturas por emitir):
**50 facturas por emitir en 28 contratos** mostraban el aviso; la mayoría por esto.

## Causa 2: el valor del ajuste salía del ΔMRR redondeado

El ajuste guardaba `final_price = ΔMRR × meses`, con el ΔMRR a 2 decimales. 6 × 1,056 = 6,336 se guarda como 6,34, así que el ΔMRR era
0,92 y el ajuste valía 0,92 × 12 = 11,04. La factura subió 87,12 − 76,03 = 11,09. El valor total del contrato (Σ `final_price`) quedó
0,05 bajo sus facturas.

## La regla

- **Conciliador: dos miradas por período.** Ítem por ítem (la de siempre) y **por producto** (el ítem base con sus ajustes: UPSELL,
  DOWNSELL o espejo de baja con `related_item_id`). La factura calza si calza en cualquiera de las dos. La mirada por producto **solo
  quita avisos**: si ítem por ítem calza, no se informa nada (hay datos antiguos con espejos de baja que el plan nunca factura). Si no
  calza en ninguna, se informa la que deja la diferencia más chica.
- **Redondeo.** El plan redondea cada ítem por separado y la línea del producto redondea una vez. Con N ítems en el producto se aceptan
  hasta N − 1 centavos de diferencia. Con un solo ítem, la tolerancia es la de siempre (un centavo ya es desvío).
- **Valor del ajuste con línea única = lo que suben las facturas**: el tramo previo (si lo hay) más, por cada factura por emitir, la
  línea nueva menos lo que llevaba el producto. El valor total del contrato y sus facturas se mueven lo mismo, al centavo. En los demás
  caminos (línea propia, línea neta), el valor sale de la diferencia mensual **sin redondear** por los meses.
- **El MRR no cambia**: sigue siendo el mensual nuevo a 2 decimales menos el vigente, y `cantidad × unitario` del ajuste lo reproduce.

## Qué cambió (`src/modules/contracts/`, sin cambios de esquema)

- `invoice-edit.ts` → `DeviationPlan.roots` (ítem → ítem raíz de su producto) y `reconcileDeviation` con las dos miradas. Sin `roots`
  (planes armados a mano en tests o lectores que no lo pasan) se comporta como antes.
- `contract-invoice-edit.service.ts` → `ITEMS_SQL` trae `categoria` y `related_item_id`; `deviationPlan` arma `roots`.
- `contract-changes.ts` → `planItemChange`: la decisión de línea única se toma antes de armar el ítem de ajuste, y su `price` /
  `final_price` salen de `adjustmentValue` (lo que suben las facturas, o la diferencia mensual exacta por los meses).

## Verificación

- `invoice-edit.spec.ts` → "por producto: el ajuste se concilia junto a su ítem base": línea única sin desvío; sin `roots`, como antes;
  líneas separadas; lo que lleva otra factura; un centavo de redondeo; producto de un solo ítem; ninguna mirada calza (informa la más
  chica); la mirada por producto no agrega avisos; quitar la línea cuenta como cambio.
- `contract-modifications-b2.spec.ts` → "el valor del ajuste es lo que suben las facturas".
- Suite de contratos completa en verde.
- **Producción, solo lectura (SimpliRoute, 53 contratos con ajustes y facturas por emitir)**: ver "Impacto".

## Impacto

- **Quién usa lo que cambió**: `reconcileDeviation` lo usan la edición de una factura por emitir (vista previa y guardar), el listado
  de desvíos del Contrato 360 (`GET /contracts/:id/invoices/deviations`), Reorganizar (`contract-invoice-reorganize.service.ts`) y la
  anulación (`invoice-void`). `planItemChange` lo usan todo cambio de precio o cantidad, los cambios programados y el lote.
- **Datos**: no se migra nada. Los avisos se calculan al leer.
- **Aragón**: el ajuste había guardado 11,04 y el contrato 87,07; la factura estaba bien (87,12). Con OK de Domi se corrigió el dato el
  29-11 (ajuste `price` / `final_price` 11,09 y contrato `total_value` 87,12; respaldo en
  `sapira_backups.aragon_ctr_2026_108_valor_ajuste_20261129_items` y `…_contract`). Verificado en solo lectura: valor total = Σ ítems =
  Σ facturas = 87,12 y la factura no marca desvío.
- **Lo que no cubre**: un contrato con facturación mensual y precios con más de 2 decimales puede acumular centavos en la última
  factura del período del producto (el plan deja el residuo en la última cuota; la línea única no). Se ve como un aviso de centavos.
