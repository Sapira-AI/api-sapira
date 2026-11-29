import { Check, Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';

import { CompanyHolding } from '@/databases/postgresql/entities/base-tenancy/company-holding.entity';
import { Contract } from '@/databases/postgresql/entities/contratos/contract.entity';
import { Price } from '@/databases/postgresql/entities/contratos/price.entity';
import { Product } from '@/databases/postgresql/entities/cotizaciones-catalogo/products.entity';
import { QuoteItem } from '@/databases/postgresql/entities/cotizaciones-catalogo/quote-item.entity';

/**
 * Entity de `public.contract_items` — generado desde prod en vivo (`hklompkypzqtglprfobu`, MCP Supabase, 2026-08-22). 1118 filas · RLS on.
 * PROMOVIDA desde espejo: el archivo termina en `.entity.ts`, así que la carga el glob de entities de database.module.ts y puede registrarse en forFeature. Desde el 2026-09-22 este archivo YA NO se regenera: es la fuente de verdad de su tabla y se edita a mano (entity → migración revisada → aplicar). El generador solo refresca el snapshot de prod contra el que su spec lo mide.
 * Referenciada por FK desde 6 tabla(s): contract_amendment_items, invoice_items, invoice_items_legacy_match, quantities, revenue_schedule_monthly, sapira_quantity_imports.
 * Constraints, índices, triggers y policies verificados en vivo con `execute_sql` (pg_catalog).
 * Triggers: trg_00_period_guard_contract_items · BEFORE INSERT OR DELETE OR UPDATE FOR EACH ROW → trg_period_guard_contract_items(); trg_audit_contract_item_changes · AFTER INSERT OR DELETE OR UPDATE FOR EACH ROW → trg_audit_contract_item_changes(); trg_calculate_contract_categoria · BEFORE INSERT FOR EACH ROW → trg_set_contract_item_categoria(); trg_contract_items_calculate_pricing · BEFORE INSERT OR UPDATE OF unit_price, quantity, billing_frequency, is_recurring, final_price, term_months, discount_type, discount_value, annual_unit_price, price_entry_mode FOR EACH ROW → auto_calculate_pricing_fields(); trg_inherit_auto_renew_from_quote_item · BEFORE INSERT FOR EACH ROW → inherit_auto_renew_from_quote_item(); trg_rsm_on_contract_item_change · AFTER INSERT OR UPDATE FOR EACH ROW → trigger_rsm_on_contract_item_change(); trg_set_contract_item_end_date · BEFORE INSERT OR UPDATE OF start_date, term_months FOR EACH ROW → set_contract_item_end_date(); trg_z_fix_renewal_annual · BEFORE INSERT FOR EACH ROW → fix_renewal_annual_fields() [WHEN ((new.categoria = 'RENEWAL'::text) AND (new.renews_item_id IS NOT NULL))]; trg_zzz_pending_renewal_on_item_change · AFTER INSERT OR UPDATE FOR EACH ROW → trigger_pending_renewal_on_item_change(); trigger_update_contract_term · AFTER INSERT OR DELETE OR UPDATE FOR EACH ROW → update_contract_term(); validate_contract_item_currency_trigger · BEFORE INSERT OR UPDATE FOR EACH ROW → validate_contract_item_currency_consistency().
 * Policies (5): Users can delete contract items from their holding (DELETE, public); Users can insert contract items for their holding (INSERT, public); Users can update contract items from their holding (UPDATE, public); Users can view contract items from their holding (SELECT, public); holding_access_contract_items (ALL, public).
 * Índice no declarado (expresión/orden/método): CREATE INDEX idx_contract_items_custom_fields ON public.contract_items USING gin (custom_fields)
 */
@Index('idx_contract_items_custom_fields', { synchronize: false })
@Entity('contract_items')
@Check('chk_contract_items_price_entry_mode', "price_entry_mode = ANY (ARRAY['monthly'::text, 'annual'::text])")
@Check(
	'contract_items_billing_frequency_check',
	"billing_frequency = ANY (ARRAY['Mensual'::text, 'Anual'::text, 'Semestral'::text, 'Trimestral'::text, 'Bianual'::text])"
)
@Check('contract_items_billing_method_check', "billing_method = ANY (ARRAY['Anticipado'::text, 'Vencido'::text])")
@Check(
	'contract_items_categoria_check',
	"(categoria IS NULL) OR (categoria = ANY (ARRAY['NEW'::text, 'REACTIVATION'::text, 'UPSELL'::text, 'CROSS-SELL'::text, 'DOWNSELL'::text, 'CHURN'::text, 'RENEWAL'::text]))"
)
@Check('contract_items_discount_type_check', "discount_type = ANY (ARRAY['Monto fijo'::text, 'Porcentaje'::text])")
// Bloque Modificaciones B2 (migración 1790710000000-ContractModificationsBlock2, spec modificaciones §9.3.9): ciclo propio del ítem.
@Check('contract_items_billing_anchor_day_check', '"billing_anchor_day" IS NULL OR ("billing_anchor_day" >= 1 AND "billing_anchor_day" <= 31)')
// Tipo explícito del ajuste (migración 1792530000000-ContractItemAdjustmentKind, `docs/cambios/tipo-de-ajuste-29-11.md`).
@Check(
	'contract_items_adjustment_kind_check',
	"(adjustment_kind IS NULL) OR (adjustment_kind = ANY (ARRAY['quantity'::text, 'price'::text, 'price_and_quantity'::text]))"
)
@Check(
	'contract_items_resulting_discount_pct_check',
	'"resulting_discount_pct" IS NULL OR ("resulting_discount_pct" >= 0 AND "resulting_discount_pct" <= 100)'
)
@Index('idx_contract_items_auto_renew_end_date', ['auto_renew', 'end_date'], { where: 'auto_renew = true' })
@Index('idx_contract_items_categoria', ['categoria'])
@Index('idx_contract_items_churn_date', ['churn_date'], { where: 'churn_date IS NOT NULL' })
@Index('idx_contract_items_contract_end_date', ['contract_id', 'end_date'])
@Index('idx_contract_items_holding_id', ['holding_id'])
@Index('idx_contract_items_monthly_price', ['monthly_price'], { where: '(monthly_price IS NOT NULL) AND (is_recurring = true)' })
@Index('idx_contract_items_price_id', ['price_id'])
@Index('idx_contract_items_quote_item_id', ['quote_item_id'])
@Index('idx_contract_items_quote_item_number', ['quote_item_number'], { where: 'quote_item_number IS NOT NULL' })
@Index('idx_contract_items_recurring_dates', ['is_recurring', 'start_date', 'end_date'], { where: 'is_recurring = true' })
@Index('idx_contract_items_related', ['related_item_id'], { where: 'related_item_id IS NOT NULL' })
export class ContractItem {
	@PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'contract_items_pkey' })
	id: string;

	@Column({ type: 'uuid', nullable: true })
	contract_id?: string;

	@Column({ type: 'uuid', nullable: true })
	product_id?: string;

	@Column({ type: 'text', nullable: false })
	product_name: string;

	@Column({ type: 'integer', nullable: true })
	term_months?: number;

	@Column({ type: 'text', nullable: true })
	currency?: string;

	@Column({ type: 'numeric', nullable: true })
	price?: number;

	@Column({ type: 'text', nullable: true })
	discount_type?: string;

	@Column({ type: 'numeric', nullable: true })
	discount_value?: number;

	@Column({ type: 'numeric', nullable: true })
	final_price?: number;

	@Column({ type: 'text', nullable: true })
	billing_method?: string;

	@Column({ type: 'text', nullable: true })
	billing_frequency?: string;

	/** Fecha de inicio para la prestación del servicio/producto y devengo de ingresos */
	@Column({ type: 'date', comment: 'Fecha de inicio para la prestación del servicio/producto y devengo de ingresos', nullable: true })
	start_date?: Date;

	@Column({ type: 'uuid', nullable: true })
	quote_item_id?: string;

	@Column({ type: 'uuid', nullable: false, default: () => 'gen_random_uuid()' })
	holding_id: string;

	@Column({ type: 'date', nullable: true })
	end_date?: Date;

	@Column({ type: 'uuid', nullable: true })
	renews_item_id?: string;

	@Column({ type: 'uuid', nullable: true })
	renewed_by_item_id?: string;

	@Column({ type: 'boolean', nullable: false, default: true })
	is_recurring: boolean;

	/** Categoría del item: NEW (logo nuevo), REACTIVATION (cliente vuelve), UPSELL (expansión), DOWNSELL (contracción), CHURN (cancelación), RENEWAL (renovación), RECURRENT (legacy/base) */
	@Column({
		type: 'text',
		comment:
			'Categoría del item: NEW (logo nuevo), REACTIVATION (cliente vuelve), UPSELL (expansión), DOWNSELL (contracción), CHURN (cancelación), RENEWAL (renovación), RECURRENT (legacy/base)',
		nullable: true,
	})
	categoria?: string;

	/** Referencia al item original (para items negativos de DOWNSELL/CHURN) */
	@Column({ type: 'uuid', comment: 'Referencia al item original (para items negativos de DOWNSELL/CHURN)', nullable: true })
	related_item_id?: string;

	/** Categorización libre del item (ej: Licencias, Servicios, Hardware) */
	@Column({ type: 'varchar', length: 64, comment: 'Categorización libre del item (ej: Licencias, Servicios, Hardware)', nullable: true })
	item_type?: string;

	/** Unidad de medida del producto/servicio (UND, PERIODOS, etc.) */
	@Column({ type: 'varchar', length: 32, comment: 'Unidad de medida del producto/servicio (UND, PERIODOS, etc.)', nullable: true })
	unit_of_measure?: string;

	/** Precio unitario base (opcional). Si existe, price = unit_price × quantity × term_months */
	@Column({
		type: 'numeric',
		precision: 18,
		scale: 6,
		comment: 'Precio unitario base (opcional). Si existe, price = unit_price × quantity × term_months',
		nullable: true,
	})
	unit_price?: number;

	/** Cantidad del producto/servicio en el contrato */
	@Column({ type: 'numeric', precision: 18, scale: 6, comment: 'Cantidad del producto/servicio en el contrato', nullable: true })
	quantity?: number;

	/** Código de cuenta contable (texto libre, opcional) */
	@Column({ type: 'varchar', length: 128, comment: 'Código de cuenta contable (texto libre, opcional)', nullable: true })
	account?: string;

	/** Campos personalizados definidos por el usuario en formato JSONB */
	@Column({ type: 'jsonb', comment: 'Campos personalizados definidos por el usuario en formato JSONB', nullable: true, default: '{}' })
	custom_fields?: any;

	/** Fecha efectiva de churn para este item. Si existe, tiene prioridad sobre end_date para cálculos. */
	@Column({
		type: 'date',
		comment: 'Fecha efectiva de churn para este item. Si existe, tiene prioridad sobre end_date para cálculos.',
		nullable: true,
	})
	churn_date?: Date;

	/** Monto mensual que se pierde por el churn. Calculado como final_price / term_months. */
	@Column({
		type: 'numeric',
		precision: 18,
		scale: 2,
		comment: 'Monto mensual que se pierde por el churn. Calculado como final_price / term_months.',
		nullable: true,
	})
	churn_monthly_amount?: number;

	/** Precio mensual del item (final_price para recurrentes). INCLUYE descuentos aplicados. Usado para cálculo de MRR. */
	@Column({
		type: 'numeric',
		precision: 18,
		scale: 2,
		comment: 'Precio mensual del item (final_price para recurrentes). INCLUYE descuentos aplicados. Usado para cálculo de MRR.',
		nullable: true,
	})
	monthly_price?: number;

	/** Precio por periodo de facturación. Para recurrentes: monthly_price × frequency_multiplier. Para one-times: (final_price/term_months) × frequency_multiplier. Usado para validar invoice_items. */
	@Column({
		type: 'numeric',
		precision: 18,
		scale: 2,
		comment:
			'Precio por periodo de facturación. Para recurrentes: monthly_price × frequency_multiplier. Para one-times: (final_price/term_months) × frequency_multiplier. Usado para validar invoice_items.',
		nullable: true,
	})
	billing_period_price?: number;

	/** Indica si este item debe renovarse automáticamente al vencer */
	@Column({ type: 'boolean', comment: 'Indica si este item debe renovarse automáticamente al vencer', nullable: false, default: false })
	auto_renew: boolean;

	/** Término en meses para la renovación automática. Si es NULL, usa el mismo term_months del item original */
	@Column({
		type: 'integer',
		comment: 'Término en meses para la renovación automática. Si es NULL, usa el mismo term_months del item original',
		nullable: true,
	})
	auto_renew_term_months?: number;

	/** Timestamp de cuándo se ejecutó la última renovación automática */
	@Column({ type: 'timestamp with time zone', comment: 'Timestamp de cuándo se ejecutó la última renovación automática', nullable: true })
	auto_renewed_at?: Date;

	/**
	 * Número de línea de cotización (quote_items.quote_item_number). En el DWH se
	 *  conoce como salesforce_quote_lineitem_id. Permite resolver contract_item_id
	 *  desde quantities cuando el DWH no provee el ID de Sapira directamente.
	 */
	@Column({
		type: 'text',
		comment:
			'Número de línea de cotización (quote_items.quote_item_number). En el DWH se\n conoce como salesforce_quote_lineitem_id. Permite resolver contract_item_id\n desde quantities cuando el DWH no provee el ID de Sapira directamente.',
		nullable: true,
	})
	quote_item_number?: string;

	/** Precio unitario anual. Fuente de verdad cuando price_entry_mode = annual. Derivado (unit_price * 12) cuando mode = monthly. */
	@Column({
		type: 'numeric',
		precision: 18,
		scale: 6,
		comment: 'Precio unitario anual. Fuente de verdad cuando price_entry_mode = annual. Derivado (unit_price * 12) cuando mode = monthly.',
		nullable: true,
	})
	annual_unit_price?: number;

	/** Subtotal anual = annual_unit_price * quantity. Usado para totales anuales sin redondeo. */
	@Column({
		type: 'numeric',
		precision: 18,
		scale: 2,
		comment: 'Subtotal anual = annual_unit_price * quantity. Usado para totales anuales sin redondeo.',
		nullable: true,
	})
	annual_price?: number;

	/** Indica cual campo es fuente de verdad: monthly (unit_price) o annual (annual_unit_price). Default: monthly. */
	@Column({
		type: 'text',
		comment: 'Indica cual campo es fuente de verdad: monthly (unit_price) o annual (annual_unit_price). Default: monthly.',
		nullable: true,
		default: 'monthly',
	})
	price_entry_mode?: string;

	/** Fecha de booking del item. Desde cuando el CMRR se registra en RSM. Si NULL, usa start_date. */
	@Column({ type: 'date', comment: 'Fecha de booking del item. Desde cuando el CMRR se registra en RSM. Si NULL, usa start_date.', nullable: true })
	booking_date?: Date;

	/** Precio unitario efectivo ANTES de la renovación (mismo price_entry_mode y escala que unit_price). Solo poblado en items con categoria=RENEWAL cuando la renovación cambió el precio. Usado por apply_renewal_price_split() al final de revenue_schedule_rebuild_contract_ccy para emitir filas RSM RENEWAL (precio base) + UPSELL/DOWNSELL (delta) en el mes efectivo, solo en columnas *_contract_ccy. revenue_schedule_apply_fx_for_contract completa system/company. */
	@Column({
		type: 'numeric',
		comment:
			'Precio unitario efectivo ANTES de la renovación (mismo price_entry_mode y escala que unit_price). Solo poblado en items con categoria=RENEWAL cuando la renovación cambió el precio. Usado por apply_renewal_price_split() al final de revenue_schedule_rebuild_contract_ccy para emitir filas RSM RENEWAL (precio base) + UPSELL/DOWNSELL (delta) en el mes efectivo, solo en columnas *_contract_ccy. revenue_schedule_apply_fx_for_contract completa system/company.',
		nullable: true,
	})
	renewal_base_unit_price?: number;

	/**
	 * Pricing v2 (`docs/v2-rediseno/spec-pricing-v2.md` §2.4, migración `1790630000000-CreatePricingV2`): modelo de precio del
	 * ítem. NULL = `standard` fijo de hoy (`unit_price` mensual × cantidad × meses).
	 */
	@Column({
		type: 'uuid',
		comment: 'Pricing v2: modelo de precio del ítem (prices). NULL = standard fijo (unit_price mensual × cantidad × meses)',
		nullable: true,
	})
	price_id?: string | null;

	/**
	 * Ciclo propio del ítem (spec modificaciones §9.3.9, migración `1790710000000-ContractModificationsBlock2`): sus períodos parten ese
	 * día, sin tramo prorrateado, y emite en su propia fecha. NULL = ciclo del contrato (`contracts.billing_anchor_day`).
	 */
	@Column({
		type: 'smallint',
		comment:
			'Ciclo propio del ítem (1–31): sus períodos parten ese día, sin tramo prorrateado, y emite en su propia fecha. NULL = ciclo del contrato (contracts.billing_anchor_day)',
		nullable: true,
	})
	billing_anchor_day?: number | null;

	/**
	 * Qué cambió el ajuste (migración `1792530000000-ContractItemAdjustmentKind`, `docs/cambios/tipo-de-ajuste-29-11.md`): lo escribe la
	 * API al crear un UPSELL / DOWNSELL / CHURN con ítem relacionado. La agrupación por producto lo usa para saber si la cantidad del
	 * ajuste son unidades (suma o resta) o el precio de las que ya había (no cuenta). NULL = ajuste anterior a la marca o ítem base.
	 */
	@Column({
		type: 'text',
		comment:
			'Qué cambió el ajuste (solo UPSELL/DOWNSELL/CHURN con related_item_id): quantity = unidades al precio vigente; price = precio de las unidades que ya había; price_and_quantity = renegociación. NULL = ajuste anterior a la marca o ítem base',
		nullable: true,
	})
	adjustment_kind?: string | null;

	/** Precio explícito del producto después del ajuste (regla de Domi 29-11: el precio es un dato, no MRR ÷ cantidad). */
	@Column({
		type: 'numeric',
		precision: 18,
		scale: 6,
		comment:
			'Precio unitario mensual de lista (antes del descuento) con que quedó el producto tras este ajuste. Solo en ajustes que tocan el precio (adjustment_kind price o price_and_quantity); NULL en el resto',
		nullable: true,
	})
	resulting_unit_price?: number | null;

	@Column({
		type: 'numeric',
		precision: 7,
		scale: 4,
		comment:
			'Descuento % con que quedó el producto tras este ajuste (0–100). Solo en ajustes que tocan el precio (adjustment_kind price o price_and_quantity); NULL en el resto',
		nullable: true,
	})
	resulting_discount_pct?: number | null;

	@ManyToOne(() => Contract, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'contract_id', referencedColumnName: 'id', foreignKeyConstraintName: 'contract_items_contract_id_fkey' })
	contract?: Contract; // entity existente (no se duplica)

	@ManyToOne(() => Product)
	@JoinColumn({ name: 'product_id', referencedColumnName: 'id', foreignKeyConstraintName: 'contract_items_product_id_fkey' })
	product?: Product; // entity existente (no se duplica)

	@ManyToOne(() => QuoteItem)
	@JoinColumn({ name: 'quote_item_id', referencedColumnName: 'id', foreignKeyConstraintName: 'contract_items_quote_item_id_fkey' })
	quoteItem?: QuoteItem; // entity existente (no se duplica)

	@ManyToOne(() => ContractItem, { onDelete: 'SET NULL' })
	@JoinColumn({ name: 'related_item_id', referencedColumnName: 'id', foreignKeyConstraintName: 'contract_items_related_item_id_fkey' })
	relatedItem?: ContractItem;

	@ManyToOne(() => ContractItem)
	@JoinColumn({ name: 'renewed_by_item_id', referencedColumnName: 'id', foreignKeyConstraintName: 'contract_items_renewed_by_item_id_fkey' })
	renewedByItem?: ContractItem;

	@ManyToOne(() => ContractItem)
	@JoinColumn({ name: 'renews_item_id', referencedColumnName: 'id', foreignKeyConstraintName: 'contract_items_renews_item_id_fkey' })
	renewsItem?: ContractItem;

	@ManyToOne(() => CompanyHolding, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'holding_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_contract_items_holding_id' })
	holding?: CompanyHolding; // entity existente (no se duplica)

	@ManyToOne(() => Price)
	@JoinColumn({ name: 'price_id', referencedColumnName: 'id', foreignKeyConstraintName: 'contract_items_price_id_fkey' })
	priceModel?: Price;
}
