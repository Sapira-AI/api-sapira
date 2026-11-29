import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Tipo explícito del ajuste y precio con que queda el producto (soporte SimpliRoute EOX S02655 / S07273, Domi 29-11;
 * `docs/cambios/tipo-de-ajuste-29-11.md`).
 *
 * - `contract_items.adjustment_kind`: qué cambió un UPSELL / DOWNSELL / CHURN con ítem relacionado (`quantity`, `price` o
 *   `price_and_quantity`). Lo escribe la API al crearlo. La agrupación por producto (`buildItemGroups`) dejaba de sumar un upsell cuya
 *   cantidad era igual a la del ítem relacionado, porque lo tomaba por un ajuste de precio (mostraba 2 y eran 4): con la marca no adivina.
 * - `contract_items.resulting_unit_price` y `resulting_discount_pct`: precio unitario mensual de lista y descuento % con que quedó el
 *   producto tras un ajuste que tocó el precio. El precio vigente de un producto es un dato, no MRR ÷ cantidad.
 *
 * Solo esquema: las filas existentes quedan en NULL (la agrupación usa con ellas la heurística de siempre; ningún número cambia hasta
 * marcar los ajustes existentes, que va en una migración aparte). ⚠️ Orden de despliegue: correr esta migración ANTES de desplegar el
 * código que lee y escribe las columnas.
 */
export class ContractItemAdjustmentKind1792530000000 implements MigrationInterface {
	name = 'ContractItemAdjustmentKind1792530000000';

	public async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "public"."contract_items" ADD COLUMN IF NOT EXISTS "adjustment_kind" text`);
		await queryRunner.query(
			`COMMENT ON COLUMN "public"."contract_items"."adjustment_kind" IS 'Qué cambió el ajuste (solo UPSELL/DOWNSELL/CHURN con related_item_id): quantity = unidades al precio vigente; price = precio de las unidades que ya había; price_and_quantity = renegociación. NULL = ajuste anterior a la marca o ítem base'`
		);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" DROP CONSTRAINT IF EXISTS "contract_items_adjustment_kind_check"`);
		await queryRunner.query(
			`ALTER TABLE "public"."contract_items" ADD CONSTRAINT "contract_items_adjustment_kind_check" CHECK ("adjustment_kind" IS NULL OR "adjustment_kind" IN ('quantity', 'price', 'price_and_quantity'))`
		);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" ADD COLUMN IF NOT EXISTS "resulting_unit_price" numeric(18,6)`);
		await queryRunner.query(
			`COMMENT ON COLUMN "public"."contract_items"."resulting_unit_price" IS 'Precio unitario mensual de lista (antes del descuento) con que quedó el producto tras este ajuste. Solo en ajustes que tocan el precio (adjustment_kind price o price_and_quantity); NULL en el resto'`
		);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" ADD COLUMN IF NOT EXISTS "resulting_discount_pct" numeric(7,4)`);
		await queryRunner.query(
			`COMMENT ON COLUMN "public"."contract_items"."resulting_discount_pct" IS 'Descuento % con que quedó el producto tras este ajuste (0–100). Solo en ajustes que tocan el precio (adjustment_kind price o price_and_quantity); NULL en el resto'`
		);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" DROP CONSTRAINT IF EXISTS "contract_items_resulting_discount_pct_check"`);
		await queryRunner.query(
			`ALTER TABLE "public"."contract_items" ADD CONSTRAINT "contract_items_resulting_discount_pct_check" CHECK ("resulting_discount_pct" IS NULL OR ("resulting_discount_pct" >= 0 AND "resulting_discount_pct" <= 100))`
		);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "public"."contract_items" DROP CONSTRAINT IF EXISTS "contract_items_resulting_discount_pct_check"`);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" DROP COLUMN IF EXISTS "resulting_discount_pct"`);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" DROP COLUMN IF EXISTS "resulting_unit_price"`);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" DROP CONSTRAINT IF EXISTS "contract_items_adjustment_kind_check"`);
		await queryRunner.query(`ALTER TABLE "public"."contract_items" DROP COLUMN IF EXISTS "adjustment_kind"`);
	}
}
