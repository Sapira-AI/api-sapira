# Sapira API Guide

## Reglas base

- Responde y documenta en espanol.
- Limita los cambios a lo solicitado y no elimines codigo existente sin instruccion explicita.
- Reutiliza modulos, servicios, providers y patrones existentes antes de crear nuevos.
- Revisa `package.json` antes de proponer dependencias, scripts o comandos.

## Stack

- NestJS + TypeScript.
- Yarn 4 definido por el proyecto.
- Arquitectura modular con controllers, services y providers.

## Convenciones

- Mantiene la estructura usual de modulo: `dtos`, `interfaces`, `schemas`, `helpers`, `controller`, `module`, `provider`, `service`.
- Crea controladores y providers siguiendo los modulos ya existentes.
- Evita refactors o simplificaciones no pedidas.
- No hagas commits ni cambios destructivos de git sin instruccion explicita.
- **La versión la sube GitHub Actions** al mezclar un PR a `qa` (`.github/workflows/version.yml` → `scripts/ci/version-bump.js`): patch por defecto, `minor`/`major` con las etiquetas `version:minor`/`version:major` del PR. En las ramas de trabajo se commitea con `git commit` normal y **nunca se toca `version`** de `package.json` (`yarn vcp` ya no existe acá): si dos ramas la cambian, el merge choca. Detalle: `docs/reglas-desarrollo/versionado.md`.
- Toda funcionalidad nueva o modificada —la haga Claude, Cursor o una persona— cierra la tarea con tres verificaciones: documentación funcional, documentación técnica y tests unitarios. Detalle abajo, en **Documentación y tests obligatorios**.
- `ROADMAP-V2.md` (raíz) es el único índice del plan v2: un documento de planificación nuevo se linkea desde ahí o no existe. El backlog operativo de fixes vive en copia espejo doble: `docs/ROADMAP-OPERATIVO.md` y `sapira-ai/docs/ROADMAP-OPERATIVO.md` — todo cambio se replica en ambos (convención en el propio archivo). Los pendientes del sistema nuevo (post-switch) viven en su bloque "Pendientes del sistema nuevo" de `docs/ROADMAP-OPERATIVO.md`, solo en este repo: **toda tarea que cierre, cambie o agregue un pendiente actualiza ese bloque en la misma entrega** (regla de Domi, 13-11).
- Prioriza documentar en la ubicación más cercana del módulo afectado: `src/modules/<modulo>/docs/` si ya existe, o `docs/` para documentación transversal.
- Usa Jest para pruebas unitarias y manten las specs dentro de `src/` con sufijo `.spec.ts`, idealmente cerca del modulo afectado.
- **Lógica de negocio en la API; triggers solo invariantes.** Toda transacción v2 que escribe fija `sapira.writer = 'api'` como primera sentencia (`setApiWriter`/`withApiWriter` de `src/modules/contracts/api-writer.ts`) y escribe cada campo explícito con la regla correcta (nunca un bug del trigger "por paridad": los fronts no conviven por módulo); los triggers legacy salen sin hacer nada ante la marca. Regla: `docs/reglas-desarrollo/logica-en-api-triggers.md`; inventario campo por campo: `docs/v2-rediseno/activacion-campos-api.md`.
- **Administración es el mismo módulo que Configuración.** Con el front nuevo, Domi decidió cambiar el nombre visible "Configuración", que la plataforma usó siempre, por "Administración" (03-10/04-10). Todo lo que se llama configuración por dentro es Administración: los permisos `VIEW_CONFIGURACION` / `EDIT_CONFIGURACION`, la key `configuracion` de `PERMISSION_MODULES`, `holding_settings`, el módulo `settings` de la API, la BFF `app/api/configuracion/*`, `ConfiguracionView`, `CONFIG_HREF`, los documentos `spec-configuracion-v2.md` / `contrato-api-configuracion.md`, etc. Si ves "configuración" en código, permisos o docs, es Administración: **no falta ningún módulo de Configuración** y no hay que crearlo. Solo cambió el nombre que ve el usuario (sidebar, títulos, matriz de roles, mensajes, centro de ayuda).
- **Enlaces al front: rutas finales, nunca `/lab/...`.** Los `href` que arma la API (tareas, alertas, actividad, correos) usan las rutas finales del front (`/clientes`, `/cotizaciones`, `/contratos`, `/planes-y-precios`, `/facturacion`, `/ingresos`, `/metricas`, `/conexiones`, `/administracion`, `/notificaciones`; mapa en `front-sapira/lib/rutas-modulos.ts`).
- **Permisos por rol: una sola regla.** `@RequirePermission` y `BillingPermissionGuard` validan con `PermissionsService` (`src/guards/permissions.service.ts`): super admin, comodín `ALL_PERMISSIONS`, "Editar incluye Ver" y rol del holding activo. No se escriben consultas de permisos propias.
- **Errores con motivo: código y datos en el cuerpo de la excepción.** Un rechazo que el front debe distinguir se lanza como `new ConflictException({ message, code, …datos })` (o `BadRequestException`, etc.): `GlobalExceptionFilter` (`src/core/filters/global-exception.filter.ts`, `httpErrorBody`) entrega `message`, `errors[{ field, message }]`, `code` y esos datos en la raíz de la respuesta, y `code` también en `error.code`. En ese cuerpo va solo lo que el cliente puede ver (ids, folios, opciones, bloqueos, vista previa): nunca un error crudo de la base o de un sistema externo. Un error que no es `HttpException` responde 500 solo con el mensaje. Un test de un rechazo con código usa la excepción real (`global-exception.filter.spec.ts`), no un cuerpo armado a mano.

## Documentación y tests obligatorios

Toda funcionalidad nueva o modificada cierra con estas tres verificaciones. La versión legible y
ampliada está en `docs/README.md`.

**1. Documentación funcional.** Obligatoria cuando el cambio toca comportamiento funcional, flujos o
reglas de negocio, contratos de entrada/salida, integraciones externas, payloads, validaciones,
errores esperados o configuración relevante para operación y soporte. Va en la ubicación más cercana:
`src/modules/<modulo>/docs/` si el módulo ya tiene carpeta propia, o `docs/cambios/` para cambios
puntuales y `docs/` para lo transversal. No hace falta para renombres internos ni refactors sin
impacto funcional visible.

**2. Documentación técnica.** Se actualiza la fuente canónica que corresponda, sin crear taxonomías
nuevas ni duplicar:

| Qué cambió | Dónde se documenta |
|---|---|
| Esquema de la base: tablas, entities, funciones, triggers, policies, grants, seeds, cron | `src/databases/postgresql/` (GUIA, README del corpus, REGISTRO-DB-COMO-CODIGO). **No se duplica en `docs/`** |
| Guards transversales, autorización y tenancy | `docs/guards/` y `docs/v2-rediseno/autorizacion-y-tenancy.md` |
| Arquitectura o diseño técnico de un módulo | `src/modules/<modulo>/docs/` |
| Decisiones técnicas transversales del rediseño | `docs/v2-rediseno/` (linkeado desde `ROADMAP-V2.md`) |

**3. Tests unitarios.** Toda funcionalidad nueva o modificada incluye specs nuevas o actualizadas en
Jest, dentro de `src/`, con sufijo `.spec.ts` y cerca del módulo afectado. Prioriza `service`,
`provider`, helpers y lógica de negocio; en `controller`, cubre su comportamiento propio y mockea
dependencias externas. Para un controlador con `HoldingScopeGuard`, los tres casos son obligatorios:
sin header → 400, holding ajeno → 403, registro de otro holding → 404.

No cierres una tarea funcional sin verificar los tres puntos. Si alguno no aplica, deja la
justificación explícita en la entrega; no lo omitas en silencio.

## Análisis de impacto antes de corregir (ley, Domi 13-10)

Ninguna corrección se commitea sin un párrafo de impacto en la entrega. Arreglar algo no puede romper
lo que no se analizó. Antes de cambiar código que ya corre en producción:

1. **Quién más lo usa.** Todo servicio, controller, función SQL, trigger, job o pantalla del front que
   lee o escribe lo que cambio (grep por el símbolo y por el campo en `src/`, `src/databases/postgresql/`
   y `front-sapira`), y todos los caminos que crean o modifican esa entidad (alta, edición, importación,
   integración CRM/ERP/Pagos/DWH, crons). Se nombran en la entrega y se actualiza el contrato documentado
   (`docs/v2-rediseno/mapa-v2-*.md`, `cobertura-*.md`).
2. **Cuántos registros reales toca.** Conteo en producción en solo lectura
   (`BEGIN TRANSACTION READ ONLY … ROLLBACK`) antes del cambio, y qué pasa con los guardados: se migran
   (solo con OK explícito de Domi, por los servicios de la API, con respaldo), se dejan o se normalizan al
   leer. Nunca se parcha un dato malo en código.
3. **Qué lo verifica.** Specs que cubren el caso y las que se agregan; cuando exista el banco de escenarios
   con base real (transacción con rollback contra QA), qué escenario lo cubre.
4. **Qué doc cambia.** Documentación funcional, técnica y centro de ayuda del front.

Si un punto no aplica, se dice por qué. El mismo texto rige en `front-sapira/AGENTS.md`; la versión
ampliada está en `front-sapira/docs/reglas-desarrollo/analisis-de-impacto.md`.

## Base de datos y esquema

- **Procedimiento completo: `src/databases/postgresql/GUIA-CAMBIOS-DE-ESQUEMA.md`** — dónde va cada
  cambio, las recetas y cómo se revisa una migración generada.
- **Pendientes para que la base sea código: `src/databases/postgresql/REGISTRO-DB-COMO-CODIGO.md`**
  (9 puntos con estado). Si resolvés uno, márcalo ahí en el mismo commit.
- `api-sapira` es el schema-as-code de todo el esquema `public`. El DDL no va en
  `front-sapira-vite/supabase/migrations/`.
- **La entity define la tabla**; lo que TypeORM no puede declarar (enums, extensiones, índices
  gin/ivfflat o con orden explícito, funciones, triggers, policies, permisos, semillas) es un asset
  en `src/databases/postgresql/`, aplicado con `yarn postgres:assets`.

### Migración o asset: la regla

**Migraciones para tablas y para eliminar o renombrar cualquier objeto. Assets para crear y
actualizar todo lo que no es tabla.**

| Cambio | Va en |
|---|---|
| Crear o alterar una tabla (columnas, PK, FK, UNIQUE, CHECK, índice btree) o activar su RLS | entity + **migración** |
| Crear o modificar una función, trigger, policy o grant | **asset**: se edita el mismo archivo |
| Crear un enum, extensión, special-index o seed | **asset** |
| Modificar un enum, extensión, special-index o seed **ya aplicado** | **migración** |
| **Eliminar o renombrar** cualquier objeto (tabla, función, trigger, policy, índice, tipo) | **migración** escrita a mano + borrar o renombrar el archivo |
| Cambiar parámetros o tipo de retorno de una función | **migración** que borra la firma vieja + asset con la nueva |
| Corregir o transformar datos existentes | **migración** |

- Una migración no crea ni redefine funciones, triggers, policies ni grants (salvo en su `down()`).
- Un asset no contiene transiciones: nada de `ALTER TABLE`, `RENAME`, ni `UPDATE`/`DELETE` de datos.
  El único `DROP` permitido es `DROP … IF EXISTS` seguido del `CREATE` del mismo objeto.
- Detalle por carpeta: GUIA → **Crear, modificar y eliminar, por carpeta**.
- **Toda tabla de `public` tiene entity viva; no hay espejos** (`database.module.spec.ts` lo exige).
  Una tabla nueva nace como entity + migración, nunca como `.espejo.ts`.
- **Los jobs de pg_cron son assets** (`cron/`), y **nunca llevan un secreto en el comando**: si llaman
  una edge function, van por `public.cron_invoke_edge_function`, que lee la URL y la clave de Vault.
  Hay una prueba que falla si aparece un token en el corpus o en los snapshots.
- **Las 74 entities promovidas (cabecera "PROMOVIDA desde espejo") ya NO se regeneran**: son la
  fuente de verdad de su tabla y se editan como cualquier entity. El generador solo refresca el
  snapshot de prod contra el que su spec las mide. Si ese spec queda en rojo, el repo y prod
  difieren: se aplica el cambio y DESPUÉS se corre `yarn schema:snapshot --target production`.
- **El CLI exige lo que antes era solo regla escrita**: `--apply` sin `--only` aborta (o `--all` a
  conciencia), no se aplica un asset con cambios sin commitear (o `--allow-dirty`), y `--target` es
  obligatorio: ya no se infiere de `NODE_ENV`.

### Reglas
- Nunca actives `synchronize`, `dropSchema` ni `migrationsRun`. `yarn schema:log` es el único uso de
  TypeORM sobre el esquema y solo lee.
- Toda migración generada se revisa antes de commitear: TypeORM emite `DROP` sobre lo que no modela.
- Todo índice de producción va declarado: `@Index` en la entity si es btree sobre columnas simples
  (los parciales también, con `@Index({ where })`), o `special-index/` si no. Lo verifica
  `entities/indices-declarados.spec.ts`.
- Un archivo por objeto, con su definición vigente. En `functions/`, `triggers/`, `rls/` y `grants/`
  se edita en su lugar y el runner re-aplica; en `types/`, `special-index/` y `seed/` un cambio va en
  una migración. Nunca dupliques un asset como `<objeto>_<motivo>.sql`.
- **Para eliminar algo**: borrar el archivo del repo no borra nada de la base, y borrar la entity no
  borra la tabla. Son dos acciones: una migración escrita a mano con los `DROP` y borrar los
  archivos. Procedimiento: `src/databases/postgresql/README.md`.
- **Sincronizar con QA o producción** empieza y termina con `yarn schema:status --target <entorno>`
  (solo lectura), primero QA y después prod, con la conexión por
  `DOTENV_CONFIG_PATH=.env.<qa|prod>.db` (las URLs se le piden a Leon; nunca se commitean).
  Migraciones antes que assets. Procedimiento: GUIA → **Sincronizar cambios a QA y producción**.
- 🔴 **`--apply` SIEMPRE lleva un `--only <ruta>` por cada asset que tocaste. Nunca corras
  `postgres:assets --apply` sin filtro**, en ningún entorno. Sin filtro aplica todo lo que no esté
  registrado en el historial. (Los 23 assets huérfanos ya se eliminaron — punto 4 del
  `REGISTRO-DB-COMO-CODIGO.md`, cerrado el 21-09 — pero la regla sigue mientras la línea base de
  cada entorno no esté registrada: punto 2 del mismo registro.)
