# Compañías con la misma razón social: etiqueta con país (soporte 29-11, SimpliRoute)

**Pedido:** en el holding SimpliRoute hay tres compañías con `legal_name` "SimpliRoute S.A.S" (Argentina, Colombia, Uruguay). En el front
nuevo los filtros, selects, tablas y Excel mostraban solo la razón social y las usuarias no las distinguían. El front anterior mostraba el
país entre paréntesis.

**Estado:** construido en `domi` (API y front), sin commit a la fecha de este documento. Sin cambios de esquema ni de datos.

## Regla

Una compañía emisora se nombra con su razón social y, **solo si otra compañía del mismo holding se llama igual**, el país entre paréntesis:
"SimpliRoute S.A.S (Argentina)". Una razón social única se ve igual que siempre. La comparación ignora mayúsculas y espacios repetidos; sin
país no se agrega sufijo.

- Front: `lib/company-label.ts` (`companyLabel`, `companyLabeler`) y `lib/hooks/use-company-label.ts` (regla en su `AGENTS.md`).
- API: `src/core/utils/company-label.ts` (espejo) para lo que la API arma ella misma.

**No cambia** `companies.legal_name` ni nada que salga de ella hacia afuera: documento tributario y PDF, correos (`{{company_name}}`,
remitente), envío al ERP, alertas, ni el `company_name` de las respuestas (sigue siendo la razón social; el orden y los filtros por
`company_name` no cambian). La importación de facturas previas sigue calzando la compañía por razón social + `company_country`.

## Cambios en la API

| Qué | Dónde | Contrato |
|---|---|---|
| Catálogo de compañías del holding | `GET /catalog/companies` (`settings/companies-catalog.controller.ts`) | `[{ id, legal_name, country, country_code }]`. Sesión + `x-holding-id`, **sin permiso de módulo**. `country` = `countries.name_es` (respaldo `companies.country`). |
| `company_id` en renovaciones | `GET /metrics/renewals` (`mrr-metrics.service.ts`) | Agrega `company_id` a cada fila (ya se leía, no se devolvía). |
| `company_id` en el detalle de devengo | `GET /metrics/revenue/schedule` (`revenue-metrics.service.ts`) | Agrega `company_id` a cada fila. |
| `company_id` en excepciones | `GET /metrics/revenue/exceptions` | Agrega `company_id` a `fx_missing`, `no_schedule` y `changed_after_close` (`no_account_mapping` ya lo traía). |
| `company_id` en contratos del cliente | `GET /clients/:id/contracts` (`client-metrics.service.ts`) | Agrega `company_id` a cada fila. |
| Excel de facturas | `GET /billing/invoices/export` (`billing-export.service.ts`) | La columna **Compañía** usa la etiqueta (`BillingReadService.companyLabels`). |

Todos son campos nuevos o un texto de una celda de Excel: ninguna respuesta pierde ni renombra campos.

### Por qué un endpoint sin permiso de módulo

Cada módulo trae su propia lista de compañías (a veces solo las que tienen datos en ese módulo) y `GET /settings/holding/tree` exige
`VIEW_CONFIGURACION`. Para saber si una razón social se repite hay que mirar **todas** las compañías del holding, y quien solo tiene Contratos
o Facturación también las ve nombradas. El endpoint entrega solo id, razón social y país; RUT, cuentas y configuración siguen detrás de
`VIEW_CONFIGURACION`.

## Análisis de impacto

1. **Quién más lo usa.** `companies.legal_name` no se toca. `company_name` se sigue devolviendo igual en todas las respuestas (contratos,
   facturación, métricas, clientes, tareas, notificaciones, integraciones); los correos, el envío al ERP y los documentos leen la razón social
   directo de la base. El único texto que cambia en la API es la columna Compañía del Excel de `GET /billing/invoices/export`. Los
   `company_id` agregados son campos opcionales nuevos.
2. **Cuántos registros reales toca.** Ninguno se escribe. Conteo en producción en solo lectura (29-11): 24 compañías en 5 holdings; **un**
   holding (SimpliRoute) con razón social repetida: "SimpliRoute S.A.S" × 3 (AR, CO, UY). Las 24 tienen `country` y `country_code`. Para los
   otros 4 holdings no cambia nada visible.
3. **Qué lo verifica.** `src/core/utils/company-label.spec.ts` (tres homónimas → sufijo; nombre único → sin sufijo; sin país; por id),
   `settings.http.spec.ts` (400 sin header, 403 holding ajeno, 200 sin permisos de módulo), `settings-controllers.spec.ts` (guards) y
   `billing-export.service.spec.ts` (columna Compañía del Excel). En el front: `lib/company-label.test.ts`,
   `lib/hooks/use-company-label.test.tsx`, la ruta BFF y un test de filtro, columna y Excel.
4. **Qué doc cambia.** Este documento, `docs/v2-rediseno/contrato-api-configuracion.md` §7.1, y en el front: `AGENTS.md`,
   `.cursor/rules/general.mdc`, `docs/reglas-desarrollo/modulos-en-construccion.md` → "Nombre de una compañía", el contrato de la BFF y el
   centro de ayuda (novedad + Administración › El holding y sus compañías).

## Límites conocidos

- Dos compañías con la misma razón social **y** el mismo país se verían iguales (0 casos hoy); lo mismo una compañía sin país.
- Las pantallas que ya distinguían no se tocaron: reportes de Cobranza y "Revisar" del alta de contrato ("Razón social · País"), árbol de
  Administración (bandera y país) y pantallas solo de Chile (RUT).
- El texto de compañía guardado dentro de una alerta ya emitida queda con la razón social.
