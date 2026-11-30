# Unificadas vistas desde el contrato secundario: cinco ajustes de pantalla y de glosa (30-11)

Origen: soporte SimpliRoute del 30-11. Al recorrer en producción el caso **Reutter CTR-2026-173** (secundario de la unificación con
CTR-2026-173-WSP) para responderle a la clienta, la sesión de soporte encontró cinco problemas. Cuatro son de lectura (pantalla) y uno
toca el texto de una línea de factura. Sigue a [`upsell-con-unificada-emitida-30-11.md`](./upsell-con-unificada-emitida-30-11.md).

Construido el 30-11 en `domi` (API y front). Sin cambios de esquema. Una migración de datos con respaldo (punto 3).

## 1 · La vista rápida de una unificada decía "Factura no encontrada" desde el secundario

La lista de Facturas de un contrato muestra las unificadas de **otro** contrato que llevan líneas suyas, pero el detalle
(`ContractsService.invoiceDetail`) exigía que la factura fuera del contrato consultado: 404.

- **API**: la lectura (`GET /contracts/:id/invoices/:invoiceId`, opción `fromOrigin`) abre también la unificada de otro contrato con
  líneas de este (`unifiedOwnerOf`, mismo criterio que la lista) y devuelve `contract_id` / `contract_number` del contrato dueño.
  Las **acciones** siguen pidiendo la factura por su contrato (llaman a `invoiceDetail` sin la opción): nada se puede escribir desde el
  secundario.
- **Front**: `FacturaVistaRapidaDrawer` la muestra completa y de solo lectura; el pie cambia las acciones por el enlace
  "Abrir en CTR-2026-173-WSP", que lleva al 360 del contrato dueño con la factura abierta (decisión de Domi 30-11: Restablecer ERP,
  referencias y deshacer la unificación se hacen solo desde el contrato dueño).

## 2 · "CLP 15" en Próxima factura y "IVA 19 %: CLP 17" en la vista rápida

Dos causas distintas con el mismo síntoma (un monto en UF rotulado en CLP):

- **Próxima factura (API, `contract-360.service.ts` › `loadInvoices`)**: en una unificada el monto ya era el aporte del contrato
  (UF 14,52) pero la moneda salía del encabezado (CLP). Ahora la moneda es la de las líneas del contrato y el equivalente en moneda de
  factura es la suma de esas líneas (CLP 601.407), o null si aún no están valorizadas. Vale para todo el calendario del 360.
- **Vista rápida (front, `Totales`)**: una Por Emitir en otra moneda de facturación y sin tipo de cambio todavía (spot) guarda el IVA en
  moneda del contrato. El bloque "Moneda de facturación" lo rotulaba con la moneda de factura (Aragón CTR-2026-108: UF 16,55 → "CLP 17").
  Ahora, sin valorizar, dice "Pendiente de tipo de cambio: los montos en CLP se calculan al emitir". En producción había 215 Por Emitir
  con ese rótulo.

## 3 · Aviso "Las facturas del contrato suman…" con ±54,48 y "Facturado UF 112,56 de UF 141,60"

Dato, no cálculo. En las unificadas hechas por el sistema anterior (31-07 al 01-10-2026) **todas** las líneas quedaron con
`invoice_items.contract_id` = el contrato del encabezado, también las que cobran un ítem de otro contrato. Todo lo que reparte una
unificada por contrato lee esa columna primero. En Reutter: la línea de USD 69 de WSP (FAC 028205) se sumaba al secundario, y la de
UF 14,52 del secundario (FAC 027913) al principal: 69 − 14,52 = 54,48 en los dos, con signo contrario.

- **Migración de datos** `1792550000000-LineasDeUnificadasConElContratoDeSuItem`: cada línea de un documento unificado pasa a tener el
  contrato de su ítem. Producción (lectura del 30-11): **19 líneas en 16 unificadas de SimpliRoute** (una de ellas cancelada), todas del
  sistema anterior. Respaldo en `sapira_backups.invoice_items_contract_id_1792550000000`; solo escribe esa columna, con la marca
  `sapira.writer = 'api'` para que el trigger heredado no la devuelva al contrato del encabezado. `down()` la restaura.
- **Aplicada el 30-11** (OK de Domi): en QA sin efecto (no tiene unificadas del sistema anterior) y en producción las 19 líneas.
  Verificado en solo lectura: las 19 con el contrato de su ítem, el resto de cada línea y el encabezado de su factura idénticos,
  ninguna línea por corregir y 19 filas en el respaldo. CTR-2026-173 suma UF 87,12 y CTR-2026-173-WSP USD 828, igual a su valor total.
- **Efecto estimado antes de aplicar** (misma consulta de la alerta, solo lectura): 18 contratos cambian su suma; **12 quedan
  cuadrados** (entre ellos CTR-2026-173 y CTR-2026-173-WSP, CTR-2026-125-GLP/-PATH, CTR-2026-150/-151, CTR-2026-156, CTR-2026-57,
  CTR-2026-72/-74, CTR-2026-86 y CTR-2026-Tercerizado) y 6 conservan una diferencia propia, ahora sin el monto ajeno
  (CTR-2026-109-EntelExp, CTR-2026-110, CTR-2026-155, CTR-2026-56, CTR-2026-6A4A47, CTR-2026-90-LuvEnv).
- **Aviso "el monto total no coincide con la suma de sus líneas"** (`header_vs_lines`): en una unificada el encabezado está en moneda
  de factura y las líneas en la moneda de cada contrato. Ahora se compara en moneda de factura y solo si está valorizada (tolerancia
  de 1 por el redondeo por línea). El resto de las facturas, como antes.

## 4 · "Desde cuándo" partía en la fecha de emisión de una factura reprogramada

`defaultEffectiveDate` (front) usaba la emisión de la próxima factura del producto: en Reutter, 23-12 (reprogramada) para el período que
parte el 01-12.

- **API**: cada grupo de producto trae `next_period_start`, el inicio del próximo período por emitir que todavía no empieza
  (`buildItemGroups`; las líneas por emitir llevan `period_start`).
- **Front**: con la próxima factura todavía por venir, la fecha por defecto es ese inicio de período; si la próxima factura ya debió
  emitirse o no queda un período por empezar, hoy. En contratos sin facturas reprogramadas y con cobro anticipado no cambia nada; en
  mes vencido sigue saliendo el inicio del período siguiente.

## 5 · Glosa del proporcional de un aumento

El contrato de Reutter **no tiene plantilla de descripción**: sus líneas traen un texto propio ("Servicio Simpliroute SERVICIO MONITOREO
RUTA DE CAMIONES- Periodo 01/11/2026 a 30/11/2026") y la línea nueva del proporcional salía con la glosa del generador ("PATHFINDER+ -
Periodo 22/10/2026 a 31/10/2026").

- Las líneas propias que un cambio de precio o cantidad agrega a un producto (el proporcional del período emitido, o todas si el
  cambio va con línea aparte) toman el texto de la línea más reciente de ese producto, con su propio período
  (`glosaBaseOf` + `productGlosa`, aplicado en `Planner.addGeneratedInvoices`).
- Solo si el contrato no tiene plantilla (con plantilla el generador ya escribe todas las líneas igual) y solo si la línea de referencia
  nombra su período como "dd/mm/aaaa a dd/mm/aaaa". Si lo escribe de otra forma ("Periodo Septiembre 2026"), queda la glosa del generador.

## Verificación

- Simulación de solo lectura sobre CTR-2026-173 (upsell +2 desde el 22-10, borrador de noviembre restablecido): el proporcional sale
  "Servicio Simpliroute SERVICIO MONITOREO RUTA DE CAMIONES- Periodo 22/10/2026 a 31/10/2026", en la factura de noviembre o en la
  factura aparte de "Cobrar ahora".
- Tests API: `contracts.service.spec` (detalle desde el secundario y aviso de encabezado), `contract-360.spec` (próxima factura
  unificada), `contract-items.spec` (`next_period_start`), `contract-changes.spec` (glosa del proporcional).
- Tests front: `FacturaVistaRapidaDrawer.test` (unificada de otro contrato y totales sin valorizar), `cambios.test` (fecha por defecto).

## Impacto

- **Quién más lo usa**: a `invoiceDetail` lo llaman también las acciones de una factura (para devolverla ya cambiada); solo la lectura
  abre la unificada ajena.
  `loadInvoices` alimenta el Resumen, el calendario y los bloqueos del 360 (en una unificada ya usaban el aporte del contrato; ahora
  con su moneda). `buildItemGroups` suma un campo. `glosaBases` solo se llena en `planItemChange` sin plantilla.
- **Registros reales**: la migración toca 19 líneas (una columna). Nada más se migra.
- **Qué no cambia**: montos, fechas y estados de las facturas; el documento tributario; lo que va al ERP.
