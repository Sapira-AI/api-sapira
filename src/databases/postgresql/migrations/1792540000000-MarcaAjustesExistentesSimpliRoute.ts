import { MigrationInterface, QueryRunner } from 'typeorm';

import { BACKUP_SCHEMA, CREATE_BACKUP_SCHEMA_SQL } from '../backups';

/**
 * Marca los ajustes que ya existen en SimpliRoute con su tipo (`contract_items.adjustment_kind`, columna de
 * `1792530000000-ContractItemAdjustmentKind`; soporte EOX S02655 / S07273, Domi 29-11; `docs/cambios/tipo-de-ajuste-29-11.md`).
 *
 * **Sin adivinar**: solo se marca el ajuste cuyo evento de creación dice qué cambió. El evento es el primero de tipo UPSELL / DOWNSELL /
 * CHURN / RENEWAL del contrato que lo nombra en `items_affected`, creado el mismo día (± 1) que el `booking_date` del ajuste:
 *
 * | Subtipo del evento | Marca |
 * |---|---|
 * | `quantity` | `quantity` |
 * | `price`, `price_step`, `percent_uplift`, `index`, `new_unit_price` | `price` |
 * | `RENEGOTIATION` (salvo el ajuste de un cambio de frecuencia o plazo, que nace junto a su RENEWAL) | `price_and_quantity` |
 * | `early`, `non_renewal`, `contract_cancel` en un DOWNSELL o CHURN (espejo de una baja) | `quantity` |
 *
 * Lo demás queda en NULL: ajustes anteriores al switch (sin evento) y eventos con varios subtipos. La agrupación usa con ellos la
 * heurística de siempre, así que no cambian; los que tienen la misma cantidad que su ítem se revisan uno por uno (lista en el doc).
 * En producción (lectura del 29-11): 20 ajustes vivos marcables; cambian de lectura S02655 (2 → 4) y S07273 (1 → 2).
 *
 * Solo SimpliRoute (decisión de Domi 29-11). Solo escribe la columna nueva, sobre filas con `adjustment_kind IS NULL`, con la marca
 * `sapira.writer = 'api'` para que los triggers heredados de `contract_items` (devengo, término del contrato, renovación pendiente) no
 * recalculen nada: ningún precio, fecha, factura ni devengo cambia.
 *
 * **Respaldo**: `<BACKUP_SCHEMA>.contract_items_adjustment_kind_1792540000000` (`../backups.ts`; fuera de `public`, RLS sin policies) con
 * cada ítem marcado y su marca. `down()` devuelve a NULL solo los que siguen con la marca de esta migración y borra el respaldo.
 * Idempotente: una segunda corrida no encuentra filas sin marca.
 */

const HOLDING_ID = '5652e95e-bb99-48f5-aa1c-13c8c2638fc6';
const BACKUP_TABLE = `${BACKUP_SCHEMA}.contract_items_adjustment_kind_1792540000000`;

/** Ajustes sin marca de SimpliRoute con la marca que se deduce del evento que los creó (`kind` NULL = no se deduce: no se toca). */
const TARGET_SQL = `
	SELECT a.id AS item_id,
		CASE
			WHEN ev.event_subtype = 'quantity' THEN 'quantity'
			WHEN ev.event_subtype IN ('price', 'price_step', 'percent_uplift', 'index', 'new_unit_price') THEN 'price'
			WHEN ev.event_subtype = 'RENEGOTIATION'
				AND NOT (p.categoria = 'RENEWAL' AND p.renews_item_id IS NOT NULL AND p.start_date = a.start_date) THEN 'price_and_quantity'
			WHEN ev.event_type IN ('DOWNSELL', 'CHURN') AND ev.event_subtype IN ('early', 'non_renewal', 'contract_cancel') THEN 'quantity'
		END AS kind,
		ev.event_id
	FROM contract_items a
	JOIN contract_items p ON p.id = a.related_item_id
	JOIN contracts c ON c.id = a.contract_id
	JOIN LATERAL (
		SELECT e.id AS event_id, e.event_type, e.event_subtype
		FROM contract_lifecycle_events e
		WHERE e.contract_id = a.contract_id
			AND e.items_affected ? a.id::text
			AND e.event_type IN ('UPSELL', 'DOWNSELL', 'CHURN', 'RENEWAL')
			AND abs(e.created_at::date - COALESCE(a.booking_date, a.start_date)) <= 1
		ORDER BY e.created_at
		LIMIT 1
	) ev ON true
	WHERE c.holding_id = '${HOLDING_ID}'
		AND a.categoria IN ('UPSELL', 'DOWNSELL', 'CHURN')
		AND a.adjustment_kind IS NULL`;

export class MarcaAjustesExistentesSimpliRoute1792540000000 implements MigrationInterface {
	name = 'MarcaAjustesExistentesSimpliRoute1792540000000';
	// Todo export de una migración debe ser su clase (schema-status.spec): lo que se consulta desde fuera se expone como estático.
	static readonly HOLDING_ID = HOLDING_ID;
	static readonly BACKUP_TABLE = BACKUP_TABLE;
	static readonly TARGET_SQL = TARGET_SQL;

	public async up(queryRunner: QueryRunner): Promise<void> {
		for (const sql of CREATE_BACKUP_SCHEMA_SQL) await queryRunner.query(sql);
		await queryRunner.query(
			`CREATE TABLE IF NOT EXISTS ${BACKUP_TABLE} (
				item_id uuid PRIMARY KEY, adjustment_kind text NOT NULL, event_id uuid, backed_up_at timestamptz NOT NULL DEFAULT now()
			)`
		);
		// Sin policies: con RLS activo, solo el dueño (la conexión de migraciones) la lee.
		await queryRunner.query(`ALTER TABLE ${BACKUP_TABLE} ENABLE ROW LEVEL SECURITY`);
		const [holding] = (await queryRunner.query(`SELECT 1 AS present FROM company_holdings WHERE id = $1`, [HOLDING_ID])) as Array<{
			present: number;
		}>;

		if (!holding) return; // Entorno sin SimpliRoute (local vacío, QA sin el holding): nada que hacer.
		// Los triggers heredados de contract_items no recalculan nada en una transacción marcada como de la API (local a la transacción).
		await queryRunner.query(`SELECT set_config('sapira.writer', 'api', true)`);
		await queryRunner.query(
			`INSERT INTO ${BACKUP_TABLE} (item_id, adjustment_kind, event_id)
			SELECT t.item_id, t.kind, t.event_id FROM (${TARGET_SQL}) t WHERE t.kind IS NOT NULL
			ON CONFLICT (item_id) DO NOTHING`
		);
		await queryRunner.query(
			`UPDATE contract_items ci SET adjustment_kind = b.adjustment_kind
			FROM ${BACKUP_TABLE} b WHERE ci.id = b.item_id AND ci.adjustment_kind IS NULL`
		);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		const [exists] = (await queryRunner.query(`SELECT to_regclass('${BACKUP_TABLE}') IS NOT NULL AS present`)) as Array<{ present: boolean }>;

		if (!exists?.present) return;
		await queryRunner.query(`SELECT set_config('sapira.writer', 'api', true)`);
		await queryRunner.query(
			`UPDATE contract_items ci SET adjustment_kind = NULL
			FROM ${BACKUP_TABLE} b WHERE ci.id = b.item_id AND ci.adjustment_kind = b.adjustment_kind`
		);
		await queryRunner.query(`DROP TABLE ${BACKUP_TABLE}`);
	}
}
