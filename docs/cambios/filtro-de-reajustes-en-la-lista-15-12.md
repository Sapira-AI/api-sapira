# Filtro y columna "Reajuste" en la lista de Contratos (15-12)

Pedido de las usuarias de SimpliRoute (Carelis, 30-11; compromiso C1 de la reunión del 09-12) y de Domi el 15-12, urgente: saber desde la lista **qué contratos tienen un reajuste aplicado en un período** y cuáles no, de modo que sirva también para los reajustes del año siguiente.

Solo lectura. **Sin cambios de esquema ni de datos**: sale de `contract_scheduled_changes`, que ya tiene los índices `(contract_id, status)` y `(contract_item_id)`.

## Qué se agregó

`GET /contracts` acepta tres parámetros nuevos y cada fila trae un dato nuevo:

| Parámetro | Valores | Qué hace |
|---|---|---|
| `adjustment` | `applied` · `scheduled` · `none` | Contratos con al menos un reajuste aplicado, con al menos uno programado, o sin ninguno (ni aplicado ni programado) |
| `adjustmentFrom` | `YYYY-MM-DD` | Inicio del período. Solo se lee junto con `adjustment` |
| `adjustmentTo` | `YYYY-MM-DD` | Fin del período. Solo se lee junto con `adjustment` |

Fila: `adjustment: { status, kind, trigger, index_code, value, date, count } | null`. Es el reajuste más reciente por fecha (el que calza con el filtro, si hay). `date` es desde cuándo rige (aplicado) o cuándo se espera (programado); `count`, cuántos calzan.

Código: `src/modules/contracts/contract-list-adjustments.ts` (la regla, en un solo lugar), `contracts.service.ts` (`list`) y `dtos/query-contracts.dto.ts`.

## La regla

- **Qué cuenta como reajuste:** los cambios programados por porcentaje (`percent_uplift`) y por índice (`index`). No cuentan los de cantidad, precio fijo, plazo ni frecuencia, ni un precio cambiado a mano en Modificar contrato.
- **Estados:** `applied` y `scheduled`. Uno cancelado no cuenta, y eso incluye el **revertido**: la reversión deja el cambio en `cancelled`. Uno omitido (`skipped`) tampoco.
- **Fecha de un reajuste aplicado:** cuenta en el período si cae ahí su **fecha programada o la fecha desde la que rige**.
  - Desde cuándo rige: la fecha del evento que lo aplicó (`contract_lifecycle_events.effective_date`). En "en la renovación" (que no tiene fecha programada), el inicio del ítem que renovó; si no se ubica, la fecha del evento.
- **Fecha de uno programado:** su fecha. En "en la renovación", el día siguiente al fin del producto (o al próximo fin de ítem del contrato, si el cambio es de todo el contrato). En "cada N meses", cualquiera de sus próximas ocurrencias que caiga en el período; sin "hasta", siempre hay una más adelante.
- **Sin período:** cualquier fecha.

### Por qué las dos fechas en un aplicado

El plan aprobado decía "la fecha programada". Al revisar los datos aparecieron reajustes programados para dic-2026 cuyo evento rige en otra fecha: 14 en SimpliRoute, de los cuales **5 rigen recién desde dic-2027** (CTR-2026-403, 404, 406, 407 y 408).

Con solo la fecha programada, "Sin reajuste en dic-2027" devolvería esos cinco contratos, que ya tienen su +15 % desde el 01-12-2027: la usuaria podría programarles otro. Con las dos fechas aparecen como aplicados en dic-2026 (cuando se programaron) y en dic-2027 (cuando rige). Es un superconjunto de lo aprobado; se le informó a Domi y lo llevó a QA así el 15-12. Si se prefiere una sola fecha, es una línea en `appliedCondition`.

## Cómo no rompe lo que hay

- Sin `adjustment`, el `WHERE` de la lista, el conteo por estado y los totales quedan **idénticos** (ni condición ni parámetros nuevos); lo cubre un test.
- La lista de filas suma un `LEFT JOIN LATERAL` para el dato de la columna: no cambia cuántas filas salen ni su orden.
- `adjustment` pasa por lista blanca en el DTO y de nuevo en el servicio; las fechas van como parámetros.

## Impacto

1. **Quién más lo usa.** `ContractsService.list` solo lo llama `GET /contracts` (`contracts.controller.ts`). En el front lo consumen la lista de Contratos, su exportación a Excel, "Seleccionar los N que cumplen el filtro", la URL y las vistas guardadas; todos salen de `contratosViewQuery`. Las tarjetas de arriba (`GET /contracts/summary`) y las acciones en lote no cambian.
2. **Cuántos registros toca.** Ninguno: es lectura. Conteo en producción (solo lectura, 15-12): 381 cambios programados en 2 holdings; en SimpliRoute 336 reajustes aplicados (315 contratos), 27 programados y 10 cancelados.
3. **Qué lo verifica.** `contract-list-adjustments.spec.ts` (13 tests: cada estado, período abierto, "cada N meses", la fila) y `contracts.service.spec.ts` (6 tests nuevos: sin filtro queda igual, con filtro llega a lista, conteo y totales, lista blanca, DTO). La consulta real corrió contra producción en solo lectura (SimpliRoute, vigentes, nov-2026 a feb-2027): 563 vigentes; 313 con reajuste aplicado, 20 con uno programado, 241 sin reajuste (11 tienen aplicado y programado: 313 + 20 − 11 + 241 = 563). Unos 300 ms por llamada.
4. **Qué doc cambia.** Este documento, el roadmap (bloque 14, F11) y, en el front, el centro de ayuda (`contratos/lista-de-contratos.md`, novedad `filtro-de-reajustes-en-contratos.md`, enlace desde `renovar-y-programar-cambios.md`) y el README de Contratos.

## Qué no cubre

- Un contrato cuyo precio se corrigió directamente por datos o a mano en Modificar contrato no figura como reajustado: el filtro lee los cambios programados.
- No se probó en pantalla desde desarrollo.
