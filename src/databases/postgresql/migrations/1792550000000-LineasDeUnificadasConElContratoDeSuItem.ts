import { MigrationInterface, QueryRunner } from 'typeorm';

import { BACKUP_SCHEMA, CREATE_BACKUP_SCHEMA_SQL } from '../backups';

/**
 * Corrige a qué contrato pertenece cada línea de las facturas unificadas hechas por el sistema anterior (soporte SimpliRoute Reutter
 * CTR-2026-173, Domi 30-11; `docs/cambios/pantalla-unificadas-desde-el-secundario-30-11.md`).
 *
 * En esas unificadas (creadas entre el 31-07 y el 01-10-2026, sin evento `INVOICE_CONSOLIDATED`) **todas** las líneas quedaron con
 * `invoice_items.contract_id` = el contrato del encabezado, también las que cobran un ítem de otro contrato. Todo lo que reparte una
 * unificada por contrato lee esa columna primero (`COALESCE(ii.contract_id, ci.contract_id, i.contract_id)`): la alerta "Las facturas
 * del contrato suman…", "Facturado" del Resumen, el aporte por contrato y en qué contratos aparece la unificada. Efecto en Reutter: la
 * línea de USD 69 de CTR-2026-173-WSP se sumaba a CTR-2026-173 (en UF) y la de UF 14,52 al revés: ±54,48 en los dos contratos.
 *
 * Regla: una línea con ítem de contrato pertenece al contrato de **ese ítem**. Solo se tocan líneas de documentos unificados
 * (`invoice_type` Unificada o Consolidada) cuyo `contract_id` difiere del de su ítem. En producción (lectura del 30-11): 19 líneas en 16
 * unificadas de SimpliRoute, 11 contratos; las unificadas del sistema nuevo ya nacen bien y no entran.
 *
 * Solo escribe `invoice_items.contract_id`, con la marca `sapira.writer = 'api'` para que el trigger heredado
 * `sync_invoice_item_contract_id` no lo devuelva al contrato del encabezado: ningún monto, fecha ni estado cambia.
 *
 * **Respaldo**: `<BACKUP_SCHEMA>.invoice_items_contract_id_1792550000000` (`../backups.ts`; fuera de `public`, RLS sin policies) con el
 * contrato anterior y el nuevo de cada línea. `down()` restaura solo las líneas que siguen con el valor de esta migración y borra el
 * respaldo. Idempotente: una segunda corrida no encuentra líneas por corregir.
 */

const BACKUP_TABLE = `${BACKUP_SCHEMA}.invoice_items_contract_id_1792550000000`;

/** Líneas de documentos unificados marcadas con un contrato distinto al de su ítem. */
const TARGET_SQL = `
	SELECT ii.id AS invoice_item_id, ii.contract_id AS contract_id_before, ci.contract_id AS contract_id_after
	FROM invoice_items ii
	JOIN invoices i ON i.id = ii.invoice_id
	JOIN contract_items ci ON ci.id = ii.contract_item_id
	WHERE i.invoice_type IN ('Unificada', 'Consolidada')
		AND ii.contract_id IS NOT NULL
		AND ci.contract_id IS NOT NULL
		AND ii.contract_id <> ci.contract_id`;

export class LineasDeUnificadasConElContratoDeSuItem1792550000000 implements MigrationInterface {
	name = 'LineasDeUnificadasConElContratoDeSuItem1792550000000';
	// Todo export de una migración debe ser su clase (schema-status.spec): lo que se consulta desde fuera se expone como estático.
	static readonly BACKUP_TABLE = BACKUP_TABLE;
	static readonly TARGET_SQL = TARGET_SQL;

	public async up(queryRunner: QueryRunner): Promise<void> {
		for (const sql of CREATE_BACKUP_SCHEMA_SQL) await queryRunner.query(sql);
		await queryRunner.query(
			`CREATE TABLE IF NOT EXISTS ${BACKUP_TABLE} (
				invoice_item_id uuid PRIMARY KEY, contract_id_before uuid NOT NULL, contract_id_after uuid NOT NULL,
				backed_up_at timestamptz NOT NULL DEFAULT now()
			)`
		);
		// Sin policies: con RLS activo, solo el dueño (la conexión de migraciones) la lee.
		await queryRunner.query(`ALTER TABLE ${BACKUP_TABLE} ENABLE ROW LEVEL SECURITY`);
		// Los triggers heredados de invoice_items no reescriben nada en una transacción marcada como de la API (local a la transacción).
		await queryRunner.query(`SELECT set_config('sapira.writer', 'api', true)`);
		await queryRunner.query(
			`INSERT INTO ${BACKUP_TABLE} (invoice_item_id, contract_id_before, contract_id_after)
			SELECT t.invoice_item_id, t.contract_id_before, t.contract_id_after FROM (${TARGET_SQL}) t
			ON CONFLICT (invoice_item_id) DO NOTHING`
		);
		await queryRunner.query(
			`UPDATE invoice_items ii SET contract_id = b.contract_id_after
			FROM ${BACKUP_TABLE} b WHERE ii.id = b.invoice_item_id AND ii.contract_id = b.contract_id_before`
		);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		const [exists] = (await queryRunner.query(`SELECT to_regclass('${BACKUP_TABLE}') IS NOT NULL AS present`)) as Array<{ present: boolean }>;

		if (!exists?.present) return;
		await queryRunner.query(`SELECT set_config('sapira.writer', 'api', true)`);
		await queryRunner.query(
			`UPDATE invoice_items ii SET contract_id = b.contract_id_before
			FROM ${BACKUP_TABLE} b WHERE ii.id = b.invoice_item_id AND ii.contract_id = b.contract_id_after`
		);
		await queryRunner.query(`DROP TABLE ${BACKUP_TABLE}`);
	}
}
