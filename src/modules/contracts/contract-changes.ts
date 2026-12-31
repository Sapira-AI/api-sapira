/**
 * Reglas **puras** de las modificaciones de contrato v2 (`docs/v2-rediseno/spec-modificaciones-contrato-v2.md` §1, §2 y §4).
 * Sin base de datos: reciben el contexto ya leído (`ChangeContext`) y el pedido, y devuelven el `ChangePlan`: el preview
 * exacto de §4 más la lista ordenada de escrituras (`ops`) que `ContractChangesService` ejecuta en una transacción.
 * El preview y la aplicación usan **el mismo cálculo** (mapa §1.2).
 *
 * Construido: `billing_conditions`, `change_entity` (fase A; razón social nueva §9.3.10), `item_remove`, `contract_cancel` (fase B;
 * decisión por factura §9.3.1), `renewal` (fase C; precio nuevo, pactos `on_renewal` y extensión de FX §9.3.4), `item_add` e
 * `item_change` (fase D; frecuencia/plazo §9.3.7, ciclo propio §9.3.9, ítems de cotización), `multicurrency`, `reactivate` (§9.3.2) y
 * `pause` / `resume` (§9.3.3, B2-5) e `item_update` (§9.2 / F4: corregir un dato mal cargado). Pactos materializados con `PlanOptions.scheduled_change` (§9.3.6); confirmar una propuesta de
 * renovación = `renewal` con origen `renewal_proposal` (§9.3.5). No construido: `price_adjustment` (es un pacto), cambio de moneda del
 * contrato (§2.9), cambio de cliente comercial o compañía emisora (§2.10).
 *
 * Fechas siempre `YYYY-MM-DD` (texto).
 */

import { type FieldError, validationException } from '@/core/utils/validation-errors';
import type { PaymentTerms } from '@/databases/postgresql/entities/clientes/client-entity.entity';

import { classifyClientItem, type ClientContractRef, latestContractEnd, pricingFields } from './api-written-fields';
import {
	addDays,
	addMonths,
	BILLING_FREQUENCY_MONTHS,
	BILLING_METHODS,
	type BillingEngineContract,
	type BillingEngineItem,
	type BillingFrequency,
	computeDueDate,
	descriptionFittedWarning,
	diffDays,
	findFixedRate,
	type FxPeriodRate,
	generateInvoices,
	isIndefiniteItem,
	itemEndDate,
	itemPeriods,
	itemPricing,
	monthsBetween,
	nextPeriodStart,
	periodStartOnOrAfter,
	type PreviewInvoice,
	type PreviewLine,
	pricedMonthlyEquivalent,
	resolveTaxRate,
	round2,
	suggestDocumentType,
	type TaxDocumentRate,
	validAnchorDay,
} from './billing-engine';
import { type CatalogPrice, catalogPriceErrors } from './catalog-prices';
import { priceStandardLine, UNIFIED_INVOICE_TYPE } from './consumption';
import { creditNotePendingEmission, ISSUED_STATUSES, PENDING_STATUS } from './contract-360';
import { cleanPaymentTerms, ContractDraftsService, isWholeContractRate, METERED_ADVANCE_MESSAGE } from './contract-drafts.service';
import {
	type AdjustmentKind,
	buildItemGroups,
	type ContractItem,
	deriveItemStatus,
	isProductAdjustment,
	type ItemGroup,
	type PendingInvoiceLine,
	productLineAt,
} from './contract-items';
import { type ContractDerivedStatus, deriveContractStatus, isItemPausedOn, type StatusPause } from './contract-status';
import {
	CHANGE_TYPES,
	type ChangeType,
	type ContractChangeDto,
	type ContractChangeRequestDto,
	DEFERRED_CHANGE_TYPES,
	type InvoiceDecisionAction,
} from './dtos/contract-changes.dto';
import { hasPricingModel, type PriceSpecDto, UF_CURRENCY } from './dtos/create-contract.dto';
import { lastPartialPeriod } from './end-off-cycle';
import { PER_INVOICE_FX_SOURCES } from './fx-rate-sources';
import { DESCRIPTION_FITTED_CODE, type DescriptionTemplate, fitDescription } from './invoice-description';
import {
	type CodedFieldError,
	codedValidationException,
	type ContractConversion,
	MULTICURRENCY_CODES,
	MULTICURRENCY_NOT_ENABLED_STEP,
	pairKey,
	toContractCurrency,
	upperCode,
	valuateLinesByPair,
} from './multicurrency';
import { isOneOffSubline, oneOffOf, type OneOffSubline, withoutOneOff } from './one-off-discount';
import {
	applyCompensation,
	type CompensationInfo,
	compensationMarker,
	type CompensationMode,
	compensationNote,
	compensationOf,
	type CompensationPeriod,
	withoutCompensation,
} from './overcharge-compensation';
import { normalizePriceSpec, priceSpecFromRow } from './price-rows';
import {
	type ConsumptionInput,
	isMetered,
	isStandardFixed,
	plainQuantityOf,
	type PricedLine,
	type PricedSubline,
	priceLine,
	priceModelName,
	type PriceSpec,
	type QuantitySource,
	validatePriceSpec,
} from './pricing-engine';
import { frequencyOfMonths, type ScheduledChangeRow } from './scheduled-change-rows';
import { documentTypeFromKind } from './tax-document-types';

// ------------------------------------------------------------------ contexto (lo que lee el servicio)

export interface ChangeContractRow {
	id: string;
	contract_number: string | null;
	status: string | null;
	client_id: string | null;
	client_entity_id: string | null;
	company_id: string | null;
	contract_currency: string;
	invoice_currency: string | null;
	system_currency: string | null;
	company_currency: string | null;
	fx_invoice_policy: string | null;
	fx_company_policy: string | null;
	group_invoices_by_period: boolean;
	auto_invoice: boolean;
	auto_send_to_odoo: boolean;
	requires_references_for_billing: boolean;
	billing_anchor_day: number | null;
	payment_terms: PaymentTerms | null;
	document_type: string | null;
	tax_document_type_id: string | null;
	tax_document_type_kind: string | null;
	/** Tasa del documento tributario del contrato (`tax_document_types.tax_rate`, %; null = la de la compañía). Ronda 3 de Configuración. */
	tax_document_tax_rate?: number | string | null;
	invoice_terms_and_conditions: string | null;
	total_value: number | null;
	contract_end_date: string | null;
	quote_id: string | null;
	company: {
		legal_name: string | null;
		tax_id: string | null;
		address: string | null;
		country: string | null;
		tax_rate: number | string | null;
		currency: string | null;
	};
	entity: { id: string | null; legal_name: string | null; tax_id: string | null; country: string | null; payment_terms: PaymentTerms | null };
	/** Tasas fijas de facturación guardadas (`purpose = 'invoice'`, por par moneda del ítem → factura). */
	fx_invoice_rates: FxPeriodRate[];
	/** Multimoneda: `contracts.requires_multicurrency_billing`. */
	requires_multicurrency_billing?: boolean;
	/** Multiempresa: `contracts.requires_multicompany_billing` (marca informativa; se edita desde `billing_conditions`). */
	requires_multicompany_billing?: boolean;
	/** Multimoneda: tasas pactadas ítem → contrato (`purpose = 'item'`), para MRR/TCV y el encabezado en moneda de contrato. */
	fx_item_rates?: FxPeriodRate[];
	/** Cierre de períodos de la compañía (`get_cutoff_date`), o null. */
	cutoff_date: string | null;
	/** Plantilla de descripción de líneas (`contracts.invoice_description_template`, spec facturas §3.6); null/ausente = la glosa de hoy. */
	invoice_description_template?: DescriptionTemplate | null;
	/** Límite de caracteres de la descripción del documento (`description_max_chars`); null/ausente = sin límite. Las glosas se ajustan a él. */
	description_max_chars?: number | null;
	/** `contracts.churn_date` (fecha de la cancelación del contrato; `reactivate` sin lista revierte los ítems con ese churn). */
	churn_date?: string | null;
	/** Todas las tasas fijas del contrato con id y propósito (renovación: extensión de las tasas de todo el contrato, §9.3.4). */
	fx_rates?: ContractFxRateRow[];
}

/** Pausa de un ítem (`contract_item_pauses`, §9.3.3) tal como la lee el plan. */
export interface ItemPauseRow extends StatusPause {
	id: string;
	extend_term: boolean;
	reason: string | null;
}

/** Fila de `contract_fx_period_rates` con su id y propósito. */
export interface ContractFxRateRow extends FxPeriodRate {
	id: string;
	purpose: 'company' | 'invoice' | 'item';
}

/** Ítem de la cotización de origen (`quote_items`) para `item_add` / `item_change` con `quote_item_id`. */
export interface QuoteItemRow {
	id: string;
	quote_id: string;
	product_id: string | null;
	product_name: string | null;
	account: string | null;
	item_type: string | null;
	unit_of_measure: string | null;
	quantity: number | null;
	/** Unitario mensual (el anual ÷ 12 si `price_entry_mode = annual`). */
	unit_price: number | null;
	annual_unit_price: number | null;
	price_entry_mode: string | null;
	discount_value: number | null;
	billing_frequency: string | null;
	billing_method: string | null;
	start_date: string | null;
	is_recurring: boolean;
	currency: string | null;
	/** Modelo de precio del ítem cotizado (`prices`), o null = standard fijo. */
	price_spec: PriceSpec | null;
}

/** Ítem tal como está en la base (mismas columnas que `GET /contracts/:id/items`) más el modelo de precio crudo para el generador. */
export interface ChangeItemRow extends Omit<ContractItem, 'status'> {
	price: number | null;
	price_id: string | null;
	/** Fila cruda con las columnas `PRICE_COLUMNS` (para `ContractActivationService.engineItem`); vacía en ítems nuevos. */
	raw: Record<string, unknown>;
}

export interface ChangeInvoiceLineRow {
	id: string;
	invoice_id: string;
	contract_item_id: string | null;
	product_id: string | null;
	description: string | null;
	quantity: number;
	unit_price: number;
	unit_price_invoice: number | null;
	discount_pct: number;
	subtotal: number;
	subtotal_invoice: number | null;
	tax_amount: number;
	tax_amount_invoice: number | null;
	total: number;
	total_invoice: number | null;
	billing_period_start: string | null;
	billing_period_end: string | null;
	unit_of_measure: string | null;
	/** `manual` = línea editada a mano en el editor de la Por Emitir (spec facturas §3.4): las modificaciones no la reescriben. */
	quantity_source?: string | null;
	/** Etapa 6 (§3.7b): línea interna de facturar por OC, ligada a su línea visible; la NC espejo replica el vínculo. */
	visible_line_id?: string | null;
	/** Origen de la tasa de la línea (`net_exact` / `manual` = tasa fijada por factura desde el 360: la modificación no la pisa). */
	fx_rate_source?: string | null;
	/** Neto (moneda de contrato, positivo) ya acreditado por NC de descuento vigentes sobre esta línea (mismo ítem, período contenido). */
	previously_credited?: number;
	/** Consumo registrado del ítem y período (`consumption_entries`): la cantidad de la línea es esa y ninguna modificación la reinicia. */
	consumption?: {
		quantity: number;
		amount_override: number | null;
		/** Precio unitario informado para el período (precio estándar por consumo): ninguna modificación lo reemplaza. */
		unit_price?: number | null;
		apply_item_discount: boolean;
		is_estimated: boolean;
	} | null;
	/** Multimoneda: moneda de origen de la línea (`invoice_items.contract_currency` = moneda del ítem); los montos `subtotal`… están en ella. */
	currency?: string | null;
	/** Multimoneda: tasa de la línea moneda del ítem → factura (`invoice_items.fx_contract_to_invoice`). */
	fx?: number | null;
	/** Fecha de la tasa de la línea (`invoice_items.fx_rate_date`). */
	fx_rate_date?: string | null;
	/** Glosa escrita a mano (`invoice_items.description_locked`, spec facturas §3.6): ninguna regeneración la toca. */
	description_locked?: boolean;
	/** Desglose guardado (`invoice_items.pricing_breakdown`): la corrección (`item_update`) lee de aquí el descuento puntual de la línea. */
	pricing_breakdown?: PricedSubline[] | null;
}

/** Montos (positivos) de una línea de NC espejo: la parte `ratio` de la línea original en ambas monedas. */
export interface MirrorLineAmounts {
	subtotal: number;
	subtotal_invoice: number | null;
	tax: number;
	tax_invoice: number | null;
}

export interface MirrorCreditNoteAmounts {
	lines: MirrorLineAmounts[];
	/** Σ positivos; el encabezado de la NC los lleva con signo negativo. */
	subtotal: number;
	tax: number;
	subtotal_invoice: number | null;
	tax_invoice: number | null;
	/** Encabezado de la NC (negativo) con la convención de `insertMirrorCreditNote`: `vat` y total en moneda de factura (o de contrato en spot). */
	header: { amount_contract_currency: number; amount_invoice_currency: number | null; vat: number; total_invoice_currency: number | null };
}

/**
 * Montos de la NC espejo (la usa `insertMirrorCreditNote` y la vista previa de anular / NC de descuento, spec facturas §3.8): por línea, la
 * parte `ratio` del subtotal en ambas monedas e IVA = subtotal × tasa. Con `exact` (anulación completa, ratio 1) cada línea copia su IVA
 * guardado en ambas monedas: la NC cancela el documento al centavo aunque el IVA de la original no sea exactamente subtotal × tasa.
 */
export function mirrorCreditNoteAmounts(
	lines: Array<{ line: Pick<ChangeInvoiceLineRow, 'subtotal' | 'subtotal_invoice' | 'tax_amount' | 'tax_amount_invoice'>; ratio: number }>,
	taxRate: number,
	exact = false
): MirrorCreditNoteAmounts {
	const amounts = lines.map(({ line, ratio }) =>
		exact && ratio === 1
			? {
					subtotal: round2(line.subtotal),
					subtotal_invoice: line.subtotal_invoice === null ? null : round2(line.subtotal_invoice),
					tax: round2(line.tax_amount),
					tax_invoice: line.subtotal_invoice === null ? null : round2(line.tax_amount_invoice ?? 0),
				}
			: {
					subtotal: round2(line.subtotal * ratio),
					subtotal_invoice: line.subtotal_invoice === null ? null : round2(line.subtotal_invoice * ratio),
					tax: round2((line.subtotal * ratio * taxRate) / 100),
					tax_invoice: line.subtotal_invoice === null ? null : round2((line.subtotal_invoice * ratio * taxRate) / 100),
				}
	);
	const subtotal = round2(amounts.reduce((sum, amount) => sum + amount.subtotal, 0));
	const tax = round2(amounts.reduce((sum, amount) => sum + amount.tax, 0));
	const hasInvoiceAmounts = amounts.every((amount) => amount.subtotal_invoice !== null);
	const subtotalInvoice = hasInvoiceAmounts ? round2(amounts.reduce((sum, amount) => sum + (amount.subtotal_invoice ?? 0), 0)) : null;
	const taxInvoice = hasInvoiceAmounts ? round2(amounts.reduce((sum, amount) => sum + (amount.tax_invoice ?? 0), 0)) : null;

	return {
		lines: amounts,
		subtotal,
		tax,
		subtotal_invoice: subtotalInvoice,
		tax_invoice: taxInvoice,
		header: {
			amount_contract_currency: -subtotal,
			amount_invoice_currency: subtotalInvoice === null ? null : -subtotalInvoice,
			vat: -(taxInvoice ?? tax),
			total_invoice_currency: subtotalInvoice === null ? null : -round2(subtotalInvoice + (taxInvoice ?? 0)),
		},
	};
}

export interface ChangeInvoiceRow {
	id: string;
	invoice_number: string | null;
	status: string | null;
	is_active: boolean;
	is_legacy: boolean;
	invoice_type: string | null;
	document_type: string | null;
	export_type: number | null;
	issue_date: string | null;
	due_date: string | null;
	client_entity_id: string | null;
	contract_currency: string | null;
	invoice_currency: string | null;
	fx: number | null;
	tax_rate: number;
	subtotal: number;
	vat: number;
	amount_invoice: number | null;
	total_invoice: number | null;
	lines: ChangeInvoiceLineRow[];
	/** Referencias cargadas (propias o vinculadas desde el contrato): el aviso al encender "Requiere OC/HES" nombra las que no tienen. */
	references_count?: number;
	/** Borrador en el ERP (`odoo_invoice_id` / `sent_to_odoo_at`): no bloquea, pero la modificación avisa `erp_draft_stale`. */
	odoo_invoice_id?: number | null;
	sent_to_odoo_at?: string | null;
	/** Emitida anulada con NC de anulación activa (`voidedSql`): no recibe otra NC. */
	voided?: boolean;
	/** Tiene documento electrónico emitido (`dte_id`): no se anula sin su NC electrónica. */
	electronic?: boolean;
	/** Factura de origen dentro de una unificada (`invoices.consolidated_into_invoice_id`). */
	consolidated_into_invoice_id?: string | null;
	/**
	 * Estado de su unificada (Brightcell 10-11): `editable` = Por Emitir sin borrador en el ERP → el origen se edita como una Por Emitir más y la
	 * unificada se vuelve a copiar sola; `in_erp` = la unificada ya tiene borrador en el ERP (bloquea); `issued` = emitida (bloquea: NC desde
	 * la unificada).
	 */
	unified_state?: UnifiedState | null;
	/** Folio (o id) de su unificada, para los avisos. */
	unified_number?: string | null;
	/** Fecha de emisión de la unificada (para nombrarla cuando aún no tiene folio). */
	unified_issue_date?: string | null;
	/** RUT/tax id del receptor guardado en la factura (para el antes del cambio de razón social). */
	client_tax_id?: string | null;
	/** NC: motivo (`churn`, `downsell`…) y factura que acredita. `reactivate` cancela las NC del churn pendientes de emisión electrónica (`creditNotePendingEmission`). */
	credit_reason?: string | null;
	/** NC: `cancellation` (espejo completo: NC y emitida Canceladas) o `discount`. */
	credit_type?: string | null;
	related_invoice_id?: string | null;
}

export interface ChangeContext {
	contract: ChangeContractRow;
	items: ChangeItemRow[];
	/** Todas las facturas no legacy del contrato con sus líneas (Por Emitir, emitidas, NC, canceladas). */
	invoices: ChangeInvoiceRow[];
	/** Ítems con filas en `quantities` (cantidades variables del front viejo). */
	quantity_override_item_ids: string[];
	/** Motivo de catálogo pedido (`reason_id`) si existe y está activo en el holding. */
	churn_reason: { id: string; name: string } | null;
	/** `change_entity`: razón social pedida, si existe en el holding. */
	new_entity: { id: string; legal_name: string | null; tax_id: string | null; country: string | null; belongs_to_client: boolean } | null;
	/** `item_add`: nombre de los productos pedidos que existen en el holding. */
	products: Map<string, string>;
	/** `billing_conditions`: documento tributario pedido si existe y corresponde a la compañía emisora. */
	/** Documento elegido en `billing_conditions` (del país de la compañía o genérico). `tax_rate` = su tasa (ronda 3 de Configuración). */
	tax_document_type: { id: string; code: string; name: string; kind: string; tax_rate?: number | null } | null;
	/** Origen cotización: la cotización si existe en el holding (multimoneda: su moneda, que hereda el ítem nuevo). */
	quote: {
		id: string;
		quote_type: string | null;
		already_applied: boolean;
		/** Líneas de la cotización ya aplicadas a un contrato (ítems con `quote_item_id` y eventos con `quote_items`), Brightcell 10-11. */
		applied_quote_item_ids?: string[];
		currency?: string | null;
	} | null;
	/** `item_add` con precios medidos: métricas facturables del holding referenciadas (id → estado). */
	billable_metrics?: Map<string, string>;
	/** `item_add` con `price_id` (etapa 3): precios de catálogo del holding referenciados (solo los que existen). */
	catalog_prices?: Map<string, CatalogPrice>;
	/** `change_entity` con `new_entity` (§9.3.10): razón social del holding con el mismo identificador tributario normalizado, si existe. */
	entity_lookup?: { id: string; legal_name: string | null; tax_id: string | null; country: string | null; belongs_to_client: boolean } | null;
	/** Pactos del contrato (`contract_scheduled_changes`, §9.3.6); la renovación aplica los `on_renewal` `scheduled` de sus ítems. */
	scheduled_changes?: ScheduledChangeRow[];
	/** Series de índices (`indicadores_economicos`) que piden los pactos `index`: código → valores ordenados por fecha. */
	index_series?: Map<string, Array<{ date: string; value: number }>>;
	/** `reactivate`: eventos de baja (CHURN/DOWNSELL) del contrato, para marcar el original con `metadata.reversed_by`. */
	churn_events?: Array<{
		id: string;
		event_type: string;
		items_affected: string[];
		effective_date: string | null;
		reversed: boolean;
		/** NC espejo completas de esa baja: emitida que pasó a Cancelada y su estado anterior (`ChangeCreated.voided_invoices`). */
		voided_invoices?: Array<{ invoice_id: string; credit_note_id: string; previous_status: string | null }>;
	}>;
	/** Origen cotización: sus ítems (`quote_item_id` de `item_add` / `item_change`). */
	quote_items?: Map<string, QuoteItemRow>;
	/** `reactivate` rama c: los otros contratos del cliente (clasificación a nivel cliente, `classifyClientItem`, §9.1 #9). */
	client_contracts?: ClientContractRef[];
	/** Pausas de los ítems del contrato (`contract_item_pauses`, §9.3.3): estado derivado, MRR, pausar y reanudar. */
	pauses?: ItemPauseRow[];
	/** Origen `renewal_proposal` (§9.3.5): el evento RENEWAL_PROPOSED pedido si existe en el contrato (`status` = `metadata.status`). */
	renewal_proposal?: { id: string; status: string; item_ids: string[] } | null;
	today: string;
}

export { frequencyOfMonths, type ScheduledChangeRow };

// ------------------------------------------------------------------ resultado

export interface ChangeBlocker {
	code: string;
	message: string;
	next_step: string | null;
}

/** `contract_cancel` (§9.3.1): factura con período desde la fecha efectiva que necesita una decisión. */
export interface InvoiceDecisionRequired {
	invoice_id: string;
	invoice_number: string | null;
	issue_date: string | null;
	status_group: 'pending' | 'issued';
	/** Neto (moneda de contrato) de lo que cae desde la fecha efectiva: lo que `cancel`/`void` quita o acredita. */
	amount_after_effective: number;
	options: Array<'emit' | 'cancel' | 'keep' | 'void'>;
	default: 'cancel' | 'void';
	reason_hint: string;
}

/** `contract_cancel`: fechas efectivas sugeridas para ajustar la cancelación (§9.3.1). */
export interface EffectiveDateSuggestion {
	effective_date: string;
	reason: 'last_issued_period' | 'current_period';
	message: string;
}
export interface ChangeWarning {
	code: string;
	message: string;
	/** Qué hacer (solo en los avisos que piden una acción aparte: `partial_billing_skipped`, `erp_draft_stale`). */
	next_step?: string | null;
}

export interface PreviewItem {
	item_id: string | null;
	/** Clave temporal de un ítem nuevo (`new:N`), para cruzar con `ops`. */
	key?: string;
	product_name: string | null;
	account: string | null;
	categoria: string | null;
	quantity: number | null;
	unit_price: number | null;
	monthly_price: number | null;
	/** `false` = pago único: la UI no lo presenta como mensual (no suma MRR). */
	is_recurring: boolean;
	start_date: string | null;
	end_date: string | null;
	related_item_id: string | null;
	renews_item_id: string | null;
}

export interface ChangeContractSnapshot {
	mrr: number;
	total_value: number;
	end_date: string | null;
	status: string;
}

/** Línea de una factura afectada en el preview (antes → después). Montos en la moneda de la línea (`currency`). */
export interface ChangeInvoiceDetailLine {
	key: string;
	product_name: string | null;
	account: string | null;
	description: string | null;
	quantity: number;
	/** Unitario de la línea **antes del descuento**: `quantity × unit_price × (1 − discount_pct / 100) = subtotal`. */
	unit_price: number;
	/** Descuento % de la línea (0 sin descuento): sin él, cantidad × unitario no da el subtotal (23-11). */
	discount_pct: number;
	subtotal: number;
	currency: string | null;
	/** Tasa moneda de la línea → factura (multimoneda; null = spot o sin conversión). */
	fx: number | null;
	fx_rate_source: string | null;
	billing_period_start: string | null;
	billing_period_end: string | null;
	/** `same` = no cambia; `changed` = cambia (con `before`); `added` = línea nueva; `removed` = se quita. */
	status: 'same' | 'changed' | 'added' | 'removed';
	before: { quantity: number; unit_price: number; discount_pct: number; subtotal: number } | null;
	/**
	 * Línea de un tramo parcial (02-11, Carelis): días del tramo, días del ciclo completo y el unitario mensual del que sale el unitario de
	 * la línea (`unit_price = monthly_unit_price / cycle_days × days`), para que la vista previa muestre la cuenta. Solo en líneas que cambian
	 * o se agregan; null en un período completo.
	 */
	proration?: { days: number; cycle_days: number; monthly_unit_price: number } | null;
}

/**
 * Factura afectada como factura (emisión, período, documento, líneas y totales antes → después), para que la vista previa del
 * cambio muestre la factura real y no una línea por factura. `after` null = la factura se anula. Totales en moneda de contrato;
 * `invoice_currency_amounts` solo con moneda de factura distinta, tasa de la factura y sin multimoneda.
 */
export interface ChangeInvoiceDetail {
	document_type: string | null;
	issue_date: string | null;
	due_date: string | null;
	billing_period_start: string | null;
	billing_period_end: string | null;
	contract_currency: string | null;
	invoice_currency: string | null;
	fx: number | null;
	tax_rate: number;
	lines: ChangeInvoiceDetailLine[];
	before: { subtotal: number; tax: number; total: number } | null;
	after: { subtotal: number; tax: number; total: number } | null;
	invoice_currency_amounts?: { before: number | null; after: number | null } | null;
}

/** Estado de un producto del contrato en la vista previa de un cambio de precio o cantidad (montos mensuales en la moneda del ítem). */
export interface ProductChangeState {
	quantity: number;
	/** Unitario mensual de lista, antes del descuento; null con modelo de precio (sale de su modelo). */
	unit_price: number | null;
	discount_pct: number;
	/** Unitario mensual final: `unit_price × (1 − discount_pct / 100)`; null con modelo de precio. */
	net_unit_price: number | null;
	mrr: number;
}

export interface ProductChange {
	item_id: string;
	product_name: string | null;
	account: string | null;
	currency: string | null;
	categoria: 'UPSELL' | 'DOWNSELL';
	/** Qué cambió: la cantidad, el precio (unitario o descuento) o los dos. Es la misma marca que guarda el ajuste. */
	kind: AdjustmentKind;
	effective_date: string;
	uses_price_model: boolean;
	before: ProductChangeState;
	after: ProductChangeState;
}

export interface ChangePreview {
	type: ChangeType;
	effective_date: string;
	contract: { before: ChangeContractSnapshot; after: ChangeContractSnapshot };
	items: {
		added: PreviewItem[];
		adjusted: PreviewItem[];
		ended: Array<{ item_id: string; churn_date: string; timing: 'early' | 'non_renewal' }>;
		groups_after: ItemGroup[];
	};
	invoices: {
		updated: Array<{
			id: string;
			invoice_number: string | null;
			issue_date: string | null;
			lines_changed: number;
			subtotal_before: number;
			subtotal_after: number;
			change: string;
			detail?: ChangeInvoiceDetail | null;
		}>;
		created: PreviewInvoice[];
		cancelled: Array<{ id: string; invoice_number: string | null; issue_date: string | null; detail?: ChangeInvoiceDetail | null }>;
		credit_notes: Array<{
			mirrors_invoice_id: string;
			mirrors_invoice_number: string | null;
			total: number;
			currency: string | null;
			fx: number | null;
			detail?: ChangeInvoiceDetail | null;
		}>;
	};
	rsm: { mrr_delta: number; momentum: string | null; first_month: string | null; months_rebuilt: number; closed_months_skipped: number };
	warnings: ChangeWarning[];
	blockers: ChangeBlocker[];
	can_apply: boolean;
	/**
	 * `item_change` (camino único de precio y cantidad, 29-11): por producto, cómo está y cómo queda. El precio va siempre en sus tres
	 * partes (unitario mensual de lista, descuento % y unitario final) y es el mismo dato con que se calcula el cambio: la pantalla lo
	 * muestra tal cual, no lo deduce de los ítems.
	 */
	product_changes?: ProductChange[];
	/** `billing_conditions` con `apply_to_pending`: Por Emitir que toman el texto nuevo y las omitidas (bloqueos del masivo de facturas). */
	pending_terms?: PendingTermsResult;
	/** `contract_cancel` (§9.3.1): facturas que piden decisión (`change.invoice_decisions`) y la decisión usada en este cálculo. */
	invoice_decisions_required?: Array<InvoiceDecisionRequired & { action: 'emit' | 'cancel' | 'keep' | 'void' }>;
	/** `contract_cancel` (§9.3.1), `item_remove` y `pause`: fechas sugeridas (fin del último período emitido = sin NC; fin del período en curso). */
	effective_date_suggestions?: EffectiveDateSuggestion[];
	/** Pactos (§9.3.4/§9.3.6/§9.3.7): pactos que el cambio aplica, omite, cancela o registra como aplicados. */
	scheduled_changes?: {
		applied: Array<{ id: string | null; kind: string; item_id: string | null; value: number; applied_value: number; trigger: string }>;
		skipped: Array<{ id: string; kind: string; item_id: string | null; reason: string }>;
		created: Array<{ kind: string; item_id: string | null; value: number; trigger: string; status: string }>;
	};
	/** Renovación (§9.3.4): tasas "de todo el contrato" que se extienden al nuevo fin (op `extend_fx_rates`). */
	fx_rates_extended?: Array<{
		id: string;
		purpose: string;
		from_currency: string;
		to_currency: string;
		period_end_before: string;
		period_end_after: string;
	}>;
	/** `scheduled_change_revert`: qué se deshace (ítems de ajuste que se quitan y emitidas que se anulan). */
	reverted_change?: {
		scheduled_change_id: string | null;
		kind: string | null;
		items: Array<{
			item_id: string;
			product_name: string | null;
			categoria: string | null;
			monthly_price: number;
			start_date: string | null;
			currency: string | null;
		}>;
		invoices_voided: Array<{ id: string; invoice_number: string | null; issue_date: string | null }>;
	};
	/** `reactivate` (§9.3.2): rama por ítem (annul = churn aún no vigente; revert = vigente en mes abierto; reactivation = mes cerrado). */
	reactivation?: Array<{ item_id: string; branch: 'annul' | 'revert' | 'reactivation'; churn_date: string | null; mirror_item_id: string | null }>;
	/** `pause` / `resume` (§9.3.3): pausa por ítem (la nueva o la que se cierra), días pausados y corrimiento del fin (`extend_term`). */
	pauses?: PausePreview[];
	/** `item_update` (§9.2, corregir un dato): cada ítem con su cuenta antes y después y los datos corregidos. */
	items_after?: ItemUpdatePreview[];
	/** `item_update` con cantidad/precio/descuento: diferencia con lo ya emitido y entre qué Por Emitir se reparte. */
	issued_difference?: IssuedDifferencePreview;
	/**
	 * Rebaja con fecha anterior a facturas emitidas en modo `compensate_next` (16-11): por producto, lo cobrado de más en cada período
	 * emitido, en qué Por Emitir del mismo producto se compensa (con menos cantidad o menor unitario, sin descuento) y el saldo que no cabe.
	 */
	issued_compensation?: IssuedCompensationPreview[];
	/** El bloqueo por facturas emitidas admite el modo `compensate_next` (`change.issued_overcharge`): la vista previa ofrece la opción. */
	issued_compensation_available?: boolean;
}

/** Un ítem en el preview de `item_update` (§9.2): cuenta antes y después y cada dato corregido (antes → después). */
export interface ItemUpdatePreview {
	item_id: string;
	product_name: string | null;
	account_before: string | null;
	account: string | null;
	changes: ItemCorrectionChange[];
}

/** Una pausa en el preview de `pause` / `resume` (§9.3.3). */
export interface PausePreview {
	item_id: string;
	product_name: string | null;
	/** Pausa existente que cierra `resume` (null en `pause`: se crea). */
	pause_id: string | null;
	pause_start: string;
	pause_end_before: string | null;
	pause_end: string | null;
	status: 'scheduled' | 'active' | 'ended' | 'cancelled';
	extend_term: boolean;
	/** Días pausados (null = pausa abierta, hasta reanudar). */
	days_paused: number | null;
	end_date_before: string | null;
	end_date_after: string | null;
}

export interface PendingTermsResult {
	updated: string[];
	skipped: Array<{ invoice_id: string; invoice_number: string | null; reason: string; message: string }>;
}

/** Fila a insertar en `contract_items` (explícita: categoría, fin, precios; mapa §4 regla 3). */
export interface NewItemRow {
	key: string;
	product_id: string | null;
	product_name: string;
	account: string | null;
	item_type: string | null;
	unit_of_measure: string | null;
	categoria: string;
	quantity: number;
	/** Unitario mensual (null si `price_entry_mode = annual`: el trigger lo deriva). */
	unit_price: number | null;
	annual_unit_price: number | null;
	price_entry_mode: 'monthly' | 'annual';
	discount_type: string | null;
	discount_value: number;
	price: number;
	final_price: number;
	currency: string;
	billing_frequency: string;
	billing_method: string;
	is_recurring: boolean;
	start_date: string;
	end_date: string;
	term_months: number;
	related_item_id: string | null;
	renews_item_id: string | null;
	booking_date: string;
	auto_renew: boolean;
	price_id: string | null;
	quote_item_id: string | null;
	/** Pricing v2: modelo de precio (inline o copiado del catálogo) a guardar en `prices` (owner = contract) y apuntar con `price_id`; null = standard fijo. */
	price_spec?: PriceSpec | null;
	/** Etapa 3: precio de catálogo del que sale la copia (`list_price_id`), o null en inline. */
	list_price_id?: string | null;
	/** Nombre a guardar en la copia (el del catálogo); null = nombre del producto. */
	price_name?: string | null;
	/** Ciclo propio (§9.3.9): día de ciclo del ítem; null/ausente = ciclo del contrato. */
	billing_anchor_day?: number | null;
	/**
	 * Solo en ajustes (29-11, EOX S02655): qué cambió (`quantity`, `price` o `price_and_quantity`). Lo escribe todo camino que crea un
	 * UPSELL / DOWNSELL / CHURN con ítem relacionado; la agrupación (`buildItemGroups`) lo usa en vez de adivinar por la cantidad.
	 */
	adjustment_kind?: AdjustmentKind | null;
	/** Precio unitario mensual de lista y descuento % con que queda el producto: solo en ajustes que tocan el precio. */
	resulting_unit_price?: number | null;
	resulting_discount_pct?: number | null;
	/**
	 * `price_model_change` solo de modo de cobro (Stanhome 10-11): el RENEWAL apunta a la misma fila de `prices` del ítem (`price_id`) y
	 * `price_spec` queda solo para que el motor tarife las Por Emitir; no se crea una versión nueva.
	 */
	reuse_price?: boolean;
	/** `price_model_change`: el precio nuevo es la versión siguiente del anterior (`prices.version`, `supersedes_price_id`). */
	price_version?: number | null;
	supersedes_price_id?: string | null;
	/** RENEWAL con otro mensual: unitario base (mensual anterior ÷ cantidad del original) para `apply_renewal_price_split`. */
	renewal_base_unit_price?: number | null;
	/** Consumos registrados por período que el generador usa al tarifar el ítem nuevo (precio medido). */
	consumption?: ConsumptionInput[];
}

/** Fila nueva de `contract_scheduled_changes` (pacto registrado por el propio cambio, p. ej. la renovación con precio nuevo). */
export interface ScheduledChangeInsert {
	/** Ítem existente o clave `new:N` de un ítem que crea el mismo cambio; null = alcance contrato. */
	contract_item_ref: string | null;
	group_key: string | null;
	parent_id: string | null;
	trigger: 'on_renewal' | 'on_date' | 'every_n_months';
	effective_date: string | null;
	kind: ScheduledChangeRow['kind'];
	value: number;
	status: 'applied' | 'skipped' | 'scheduled';
	status_reason: string | null;
	applied_value: number | null;
	origin: Record<string, unknown>;
	notes: string | null;
}

export interface ChangeLineAmounts {
	quantity: number;
	unit_price: number;
	discount_pct: number;
	subtotal: number;
	tax_amount: number;
	total: number;
	billing_period_end?: string;
	/** Pausa (§9.3.3): la línea queda desde el día siguiente al fin de la pausa. */
	billing_period_start?: string;
	description_suffix?: string;
	/** Glosa completa nueva (tramo prorrateado con su período real, 02-11); gana al sufijo. Una glosa escrita a mano no se toca. */
	description?: string;
	/** Línea con consumo registrado: desglose del motor recalculado con la cantidad registrada (null/ausente = no se toca). */
	pricing_breakdown?: PricedSubline[] | null;
	quantity_source?: string | null;
}

/** Clave de la razón social que crea `change_entity` con `new_entity` (se resuelve al id real al escribir). */
export const NEW_ENTITY_KEY = 'new:entity';

export type WriteOp =
	| { kind: 'insert_item'; item: NewItemRow }
	/**
	 * "Actualizar el precio" (`price_update`, F23): unitario base de un RENEWAL para que el devengo separe su delta de precio
	 * (`apply_renewal_price_split`). Con `renews_key`, además re-enlaza la renovación ya creada con el tramo nuevo que queda entre el
	 * producto y ella (`renewed_by_item_id` del tramo y `renews_item_id` de la renovación): la cadena sigue siendo una sola.
	 */
	| { kind: 'set_renewal_base'; item_id: string; renews_key?: string; renewal_base_unit_price: number | null }
	| {
			kind: 'update_item';
			item_id: string;
			set: {
				churn_date?: string | null;
				churn_monthly_amount?: number | null;
				renewed_by_key?: string;
				end_date?: string;
				term_months?: number;
				price?: number;
				final_price?: number;
				/** `billing_conditions.auto_renew` (§9.3.5). */
				auto_renew?: boolean;
				/** `item_update` (§9.2): cuenta del ítem (NULL = sin cuenta). */
				account?: string | null;
				/** `item_update` (corregir la fecha de inicio): inicio corregido (con `term_months`, `price` y `final_price` de los meses nuevos). */
				start_date?: string;
				/** `item_update` (corregir un dato): glosa, tipo y valores del ítem (precios derivados ya calculados con `pricingFields`). */
				product_name?: string;
				item_type?: string | null;
				quantity?: number;
				unit_price?: number | null;
				annual_unit_price?: number | null;
				annual_price?: number | null;
				price_entry_mode?: string | null;
				discount_type?: string | null;
				discount_value?: number;
				monthly_price?: number | null;
				billing_period_price?: number | null;
				/** `item_update` con `price` (corregir el modelo de precio): modo de cobro del ítem. */
				billing_method?: string;
			};
	  }
	/** `item_update` con `price`: fila nueva de `prices` (owner contract) con el modelo correcto; el ítem pasa a apuntarla. */
	| {
			kind: 'set_item_price';
			item_id: string;
			product_id: string | null;
			currency: string | null;
			name: string;
			spec: PriceSpec;
			version: number;
			supersedes_price_id: string | null;
	  }
	/** `item_update` (corrección): motivo del desvío de la Por Emitir que recibe su parte de la diferencia emitida (`invoice_adjustments`). */
	| { kind: 'insert_invoice_adjustment'; invoice_id: string; type: 'correction' | 'downsell'; amount_diff: number; notes: string }
	/** `pause` (§9.3.3): fila nueva en `contract_item_pauses` (se liga al evento con `pause_event_id`). */
	| {
			kind: 'insert_pause';
			pause: {
				contract_item_id: string;
				pause_start: string;
				pause_end: string | null;
				extend_term: boolean;
				status: 'scheduled' | 'active';
				reason: string | null;
			};
	  }
	/** `resume` (§9.3.3): cierra la pausa (`pause_end = reanudación − 1`, `ended`; o `cancelled` si aún no empezaba) y la liga al evento. */
	| { kind: 'update_pause'; id: string; set: { pause_end: string | null; status: 'ended' | 'cancelled' } }
	/** `reactivate` (rama anular/revertir): quita el espejo CHURN/DOWNSELL (sin facturas propias) y sus filas de RSM. */
	| { kind: 'delete_item'; item_id: string }
	/** `scheduled_change_revert`: borra el ítem de ajuste **después** de la NC espejo (sus líneas copian el ítem); mismas filas que `delete_item`. */
	| { kind: 'delete_reverted_item'; item_id: string }
	/** `price_model_change`: los consumos del ítem desde el corte pasan al ítem que lo continúa (RENEWAL con el modelo nuevo). */
	| { kind: 'move_consumption'; from_item_id: string; to_key: string; from_period: string }
	/** `change_entity` con `new_entity`: `client_entities` + `client_entity_clients` (`is_primary = false`); id → `NEW_ENTITY_KEY`. */
	| {
			kind: 'insert_entity';
			entity: {
				client_id: string;
				legal_name: string;
				tax_id: string;
				country: string;
				address: string | null;
				email: string | null;
				payment_terms: PaymentTerms | null;
			};
	  }
	/** Renovación (§9.3.4): mueve `period_end` de las tasas "de todo el contrato" al nuevo fin. */
	| { kind: 'extend_fx_rates'; rates: Array<{ id: string; period_end: string }> }
	/** Pacto nuevo (aplicado/omitido en el acto, o hija de `every_n_months`); los `applied` se ligan al evento del cambio. */
	| { kind: 'insert_scheduled_change'; row: ScheduledChangeInsert }
	/** Pacto existente: estado, motivo, valor aplicado o próxima fecha; `applied` se liga al evento del cambio. */
	| {
			kind: 'update_scheduled_change';
			id: string;
			set: {
				status?: ScheduledChangeRow['status'];
				status_reason?: string | null;
				applied_value?: number | null;
				next_effective_date?: string;
			};
	  }
	/** `reactivate`: el evento de baja original recibe `metadata.reversed_by` (id del evento nuevo). */
	| { kind: 'mark_events_reversed'; event_ids: string[] }
	/** `item_update` (§9.2): regenera con la plantilla del contrato la glosa de estas líneas Por Emitir no protegidas (después de `update_item`). */
	| { kind: 'regenerate_descriptions'; line_ids: string[] }
	| { kind: 'update_line'; invoice_id: string; line_id: string; values: ChangeLineAmounts }
	| { kind: 'delete_line'; invoice_id: string; line_id: string }
	| { kind: 'recompute_header'; invoice_id: string; cancel_if_empty: boolean; note: string }
	| { kind: 'cancel_invoice'; invoice_id: string; note: string }
	/**
	 * `reactivate`: NC de la baja aún sin emisión electrónica que se retira (queda inactiva y Cancelada). Si era espejo completo, la emitida
	 * que anulaba vuelve a su estado anterior (`restore`).
	 */
	| { kind: 'withdraw_credit_note'; credit_note_id: string; note: string; restore: { invoice_id: string; status: string } | null }
	| { kind: 'create_invoices'; invoices: PreviewInvoice[]; fixed_rates: Array<number | null>; merge_into: Array<string | null> }
	| {
			kind: 'credit_note';
			mirrors: ChangeInvoiceRow;
			lines: Array<{ line: ChangeInvoiceLineRow; ratio: number; period_start: string }>;
			note: string;
	  }
	| { kind: 'update_invoices_fields'; invoice_ids: string[]; set: Record<string, unknown> }
	| { kind: 'update_invoices_document'; invoice_ids: string[]; document_type: string; export_type: 0 | 1; tax_rate: number }
	| {
			kind: 'update_invoices_fx';
			/** `lines` (multimoneda): tasa por línea (su par); el encabezado toma `fx` (la del único par convertidor o null). */
			targets: Array<{
				invoice_id: string;
				fx: number | null;
				lines?: Array<{
					line_id: string;
					fx: number | null;
					amounts: { unit_price: number; subtotal: number; tax: number; total: number } | null;
				}>;
			}>;
			invoice_currency: string;
	  }
	| {
			kind: 'insert_fx_rates';
			rates: Array<{
				/** Default `invoice`; `item` = tasa pactada ítem → contrato (multimoneda). */
				purpose?: 'invoice' | 'item';
				from_currency: string;
				to_currency: string;
				rate: number;
				period_start: string;
				period_end: string;
			}>;
	  }
	/** Multimoneda: enciende/apaga `requires_multicurrency_billing` (va antes de los ítems: el validador de ítems lo lee). */
	| { kind: 'set_multicurrency'; enabled: boolean }
	| { kind: 'update_contract'; set: Record<string, unknown>; bypass_end_date_guard: boolean };

export interface ChangeEvent {
	type: string;
	subtype: string | null;
	title: string;
	description: string;
	amount_delta: number;
	/** Ids de ítems existentes afectados; los nuevos se agregan al escribir. */
	items_affected: string[];
	new_item_keys: string[];
	/** Mes desde el que se reconstruye el RSM (null = sin RSM). */
	rsm_from_month: string | null;
	metadata: Record<string, unknown>;
}

export interface ChangePlan {
	preview: ChangePreview;
	ops: WriteOp[];
	event: ChangeEvent;
	/** Ítems del contrato después del cambio (los nuevos con `id = key`). */
	items_after: ChangeItemRow[];
}

// ------------------------------------------------------------------ catálogos

/** Estados mostrados en que se admite cada tipo (Supuesto 1 de la spec: siguen el estado derivado). */
export const ALLOWED_STATES: Record<ChangeType, ContractDerivedStatus[]> = {
	billing_conditions: ['draft', 'active', 'pending_renewal', 'paused'],
	change_entity: ['active', 'pending_renewal', 'paused'],
	item_remove: ['active', 'pending_renewal', 'paused'],
	contract_cancel: ['active', 'pending_renewal', 'expired', 'paused'],
	renewal: ['active', 'pending_renewal', 'expired', 'paused'],
	item_add: ['active'],
	item_change: ['active', 'pending_renewal'],
	multicurrency: ['active', 'pending_renewal', 'expired', 'paused'],
	// Reactivar (§9.3.2): contrato Cancelado o ítems con churn de un contrato vigente (S3-9); sin nada que reactivar → `not_cancelled`.
	reactivate: ['cancelled', 'active', 'pending_renewal', 'expired'],
	// Pausa / reanudación (§9.3.3): pausar un contrato vigente; reanudar también uno Pausado (todos sus recurrentes pausados).
	pause: ['active', 'pending_renewal'],
	resume: ['active', 'pending_renewal', 'paused'],
	// Datos no comerciales del ítem (§9.2, cuenta): cualquier estado salvo En revisión (borrador: se edita el borrador) y Cancelado.
	item_update: ['active', 'pending_renewal', 'expired', 'paused'],
	// Cambio de modelo de precio (§9.3.11): contrato vigente (Activo o Por renovar).
	price_model_change: ['active', 'pending_renewal'],
	// Revertir un cambio programado aplicado: mismo alcance que el cambio de precio, más Vencido (el ajuste pudo quedar en un ítem ya terminado).
	scheduled_change_revert: ['active', 'pending_renewal', 'expired', 'paused'],
};

export const STATUS_LABELS: Record<ContractDerivedStatus, string> = {
	active: 'Activo',
	pending_renewal: 'Por renovar',
	expired: 'Vencido',
	draft: 'En revisión',
	paused: 'Pausado',
	cancelled: 'Cancelado',
	other: 'sin estado',
};

/** Por qué cada tipo diferido no es un cambio (el reajuste es un pacto, §9.3.6). */
export const DEFERRED_MESSAGES: Record<(typeof DEFERRED_CHANGE_TYPES)[number], string> = {
	price_adjustment:
		'El reajuste (IPC, UF, escalamientos) es un pacto: créalo en POST /contracts/:id/scheduled-changes y aplícalo con …/:changeId/apply (spec §9.3.6)',
};

export const REOPEN_PERIOD_STEP = 'Reabrir el período en Configuración → Sistema → Cierre de períodos';
export const CONTRACT_CANCELLED = 'Cancelado';
const REMOVAL_CATEGORIES = new Set(['CHURN', 'DOWNSELL']);
const DELTA_CATEGORIES = new Set(['UPSELL', 'DOWNSELL']);

/**
 * `reactivate`: estado al que vuelve la emitida que anulaba una NC espejo completa de la baja (NC y emitida nacieron Canceladas, 12-10). Sale
 * del evento de la baja (`voided_invoices.previous_status`); sin ese dato (bajas anteriores), Enviada si está en el ERP y si no Emitida (el
 * job de vencidas y los pagos la llevan después a Vencida o Pagada). `null` si la NC no era espejo completo.
 */
export function voidedRestore(
	ctx: Pick<ChangeContext, 'churn_events' | 'invoices'>,
	creditNote: ChangeInvoiceRow
): { invoice_id: string; status: string } | null {
	if (creditNote.credit_type !== 'cancellation' || !creditNote.related_invoice_id) return null;
	const recorded = (ctx.churn_events ?? []).flatMap((event) => event.voided_invoices ?? []).find((row) => row.credit_note_id === creditNote.id);
	const original = ctx.invoices.find((row) => row.id === creditNote.related_invoice_id);
	const fallback = original && (original.odoo_invoice_id || original.sent_to_odoo_at) ? 'Enviada' : 'Emitida';

	return { invoice_id: creditNote.related_invoice_id, status: recorded?.previous_status || fallback };
}

// ------------------------------------------------------------------ helpers

const num = (value: unknown) => Number(value ?? 0) || 0;
const round6 = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
const upper = (value: unknown) =>
	String(value ?? '')
		.trim()
		.toUpperCase();
const money = (value: number) => value.toLocaleString('es-CL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const month = (iso: string) => `${iso.slice(0, 7)}-01`;

/** Meses (entero, hacia arriba) que cubre `[start, end]` en meses calendario del propio ítem (mínimo 1). */
export const monthsCeil = (start: string, end: string): number => {
	let months = 0;

	while (addDays(addMonths(start, months + 1), -1) < end) months += 1;

	return months + 1;
};

/** `end` es un número entero de meses desde `start` (fin = inicio + n meses − 1 día)? Devuelve n o null. */
export const wholeMonths = (start: string, end: string): number | null => {
	const n = monthsCeil(start, end);

	return itemEndDate(start, n) === end ? n : null;
};

/** Mensual del ítem: `monthly_price` o, si falta, `final_price / term_months`. */
export const itemMonthly = (item: Pick<ChangeItemRow, 'monthly_price' | 'final_price' | 'price' | 'term_months'>): number => {
	if (item.monthly_price !== null && item.monthly_price !== undefined) return num(item.monthly_price);
	const term = num(item.term_months);

	return term > 0 ? round2(num(item.final_price ?? item.price) / term) : num(item.final_price ?? item.price);
};

/** Ítems recurrentes "vivos": no son espejos de baja, no tienen churn ni renovación. */
const liveRecurring = (items: ChangeItemRow[]) =>
	items.filter(
		(item) => item.is_recurring !== false && !REMOVAL_CATEGORIES.has(item.categoria ?? '') && !item.churn_date && !item.renewed_by_item_id
	);

/**
 * Fin del contrato (decisión de Domi 01-10, una sola regla con el alta y la activación): el MAYOR fin de los recurrentes vivos
 * (`latestContractEnd` de `api-written-fields.ts`); `null` si alguno es indefinido o no queda ninguno vivo.
 */
export const contractEndOf = (items: ChangeItemRow[]): string | null => latestContractEnd(items) ?? null;

/**
 * Multimoneda (spec §5): copia del ítem con sus montos (mensual, valor) en moneda de contrato con la tasa pactada ítem → contrato (a su
 * inicio). Sin conversión o en la moneda del contrato, el mismo ítem.
 */
const inContractCurrency = (item: ChangeItemRow, conversion?: ContractConversion | null): ChangeItemRow => {
	if (!conversion || !item.currency || upperCode(item.currency) === upperCode(conversion.contract_currency)) return item;
	const date = item.start_date ?? '';
	const convert = (value: number | null) =>
		value === null || value === undefined
			? value
			: toContractCurrency(num(value), item.currency, conversion.contract_currency, conversion.item_rates, date);

	return { ...item, monthly_price: convert(item.monthly_price), final_price: convert(item.final_price), price: convert(item.price) };
};

/** MRR del contrato a una fecha = Σ MRR del ítem madre (misma regla del 360); multimoneda: cada ítem a moneda de contrato con su tasa `item`. */
export const contractMrr = (items: ChangeItemRow[], date: string, conversion?: ContractConversion | null): number =>
	round2(
		buildItemGroups(
			items.map((item) => inContractCurrency(item, conversion)),
			date
		).reduce((sum, group) => sum + group.mrr, 0)
	);

/**
 * Ítems que cuentan para el MRR a una fecha (§9.3.3): sin los pausados ese día ni los ajustes ligados a un ítem pausado (MRR 0 en el tramo).
 * Sin pausas, la misma lista.
 */
export const unpausedOn = (items: ChangeItemRow[], pauses: StatusPause[] | undefined, date: string): ChangeItemRow[] => {
	if (!pauses?.length) return items;
	const paused = new Set(items.filter((item) => isItemPausedOn(pauses, item.id, date)).map((item) => item.id));

	return items.filter((item) => !paused.has(item.id) && !(item.related_item_id && paused.has(item.related_item_id)));
};

/** TCV (`contracts.total_value`) = Σ `final_price`; multimoneda: cada ítem × su tasa `item` (spec §5). */
const totalValue = (items: ChangeItemRow[], conversion?: ContractConversion | null) =>
	round2(items.reduce((sum, item) => sum + num(inContractCurrency(item, conversion).final_price), 0));

/** Conversión del contrato (moneda + tasas `item`), con tasas extra que agrega el propio cambio. */
export const conversionOf = (contract: ChangeContractRow, extra: FxPeriodRate[] = []): ContractConversion => ({
	contract_currency: upperCode(contract.contract_currency),
	item_rates: [...(contract.fx_item_rates ?? []), ...extra],
});

/** Por Emitir activa recalculable: no legacy, no unificada, no NC/ND. */
export type UnifiedState = 'editable' | 'in_erp' | 'issued';

/** Origen dentro de una unificada Por Emitir sin borrador en el ERP: se edita como Por Emitir y la unificada se re-copia (Brightcell 10-11). */
/** Línea de referencia de un producto: su texto y el período que nombra. */
export interface GlosaBase {
	description: string;
	start: string;
	end: string;
}

const slashDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * Texto para una línea nueva de un producto, igual al de su línea de referencia pero con el período de la línea nueva (30-11, Reutter
 * CTR-2026-173: el proporcional de un aumento salía "PATHFINDER+ - Periodo 22/10/2026 a 31/10/2026" junto a líneas del mismo producto
 * escritas "Servicio … - Periodo 01/11/2026 a 30/11/2026"). Solo cuando la referencia nombra su período como "dd/mm/aaaa a dd/mm/aaaa";
 * si lo escribe de otra forma ("Periodo Septiembre 2026") devuelve null y la línea conserva la glosa del generador.
 */
export function productGlosa(base: GlosaBase, start: string, end: string): string | null {
	const period = `${slashDay(base.start)} a ${slashDay(base.end)}`;

	return base.description.includes(period) ? base.description.replace(period, `${slashDay(start)} a ${slashDay(end)}`) : null;
}

/**
 * Línea de referencia del producto para las líneas que un cambio le agrega: la más reciente del ítem (en facturas vigentes) cuyo texto
 * nombra su período. Sin plantilla de descripción en el contrato solamente: con plantilla el generador ya escribe todas las líneas igual
 * y copiar un texto arrastraría sus variables (cantidad, precio).
 */
export function glosaBaseOf(ctx: Pick<ChangeContext, 'contract' | 'invoices'>, itemId: string): GlosaBase | null {
	if (ctx.contract.invoice_description_template) return null;
	const lines = ctx.invoices
		.filter((invoice) => invoice.status !== 'Cancelada' && !invoice.voided && !/^(NC|ND)$/i.test(invoice.document_type ?? ''))
		.flatMap((invoice) => invoice.lines)
		.filter((line) => line.contract_item_id === itemId && line.description && line.billing_period_start && line.billing_period_end)
		.sort((a, b) => (b.billing_period_start ?? '').localeCompare(a.billing_period_start ?? ''));

	for (const line of lines) {
		const base = { description: line.description!, start: line.billing_period_start!, end: line.billing_period_end! };

		if (productGlosa(base, base.start, base.end)) return base;
	}

	return null;
}

/** Cómo se nombra una unificada en avisos y bloqueos: su folio o, si aún no lo tiene, su fecha de emisión (nunca el identificador interno). */
export const unifiedLabel = (number: string | null | undefined, issueDate: string | null | undefined) =>
	number ?? (issueDate ? `por emitir del ${issueDate}` : 'por emitir');

export const isOriginOfEditableUnified = (invoice: ChangeInvoiceRow) =>
	!invoice.is_active && !!invoice.consolidated_into_invoice_id && invoice.unified_state === 'editable';

export const isEditablePending = (invoice: ChangeInvoiceRow) =>
	invoice.status === PENDING_STATUS &&
	(invoice.is_active || isOriginOfEditableUnified(invoice)) &&
	!invoice.is_legacy &&
	invoice.invoice_type !== UNIFIED_INVOICE_TYPE &&
	!/^(NC|ND)$/i.test(invoice.document_type ?? '');

/** Emitida (no NC/ND) **sin anular**: una anulada con NC de anulación activa no recibe otra NC (spec facturas §3.8). */
export const isIssued = (invoice: ChangeInvoiceRow) =>
	ISSUED_STATUSES.includes((invoice.status ?? '') as (typeof ISSUED_STATUSES)[number]) &&
	!/^(NC|ND)$/i.test(invoice.document_type ?? '') &&
	invoice.voided !== true;

/** Por Emitir facturada por OC (§3.7b: tiene líneas internas con `visible_line_id`): fija en el calendario, las modificaciones no la tocan. */
export const isPartialBilled = (invoice: ChangeInvoiceRow) => invoice.lines.some((line) => Boolean(line.visible_line_id));

/**
 * Glosa de una línea que el planificador escribe a mano (tramos prorrateados del downsell, 02-11): la misma plantilla del contrato que usa
 * el generador (`invoice_description_template`, o la glosa de hoy), con el período **real** del tramo y ajustada al límite del documento.
 */
export function lineGlosa(
	contract: Pick<
		ChangeContractRow,
		'invoice_description_template' | 'description_max_chars' | 'contract_currency' | 'invoice_currency' | 'contract_number'
	>,
	item: Pick<ChangeItemRow, 'product_name' | 'account' | 'unit_of_measure' | 'currency'>,
	line: { start: string; end: string; quantity: number; unit_price: number; amount: number; note?: string | null }
): string {
	return fitDescription(
		contract.invoice_description_template ?? null,
		{
			line_kind: 'standard',
			product_name: item.product_name ?? 'Producto',
			account: item.account ?? null,
			period_start: line.start,
			period_end: line.end,
			quantity: line.quantity,
			unit: item.unit_of_measure ?? null,
			quantity_final: true,
			unit_price: line.unit_price,
			amount: line.amount,
			contract_currency: item.currency ?? contract.contract_currency ?? null,
			invoice_currency: contract.invoice_currency ?? contract.contract_currency ?? null,
			fx_rate: null,
			contract_number: contract.contract_number ?? null,
			note: line.note ?? null,
		},
		contract.description_max_chars ?? null
	).text;
}

/**
 * Downsell prorrateado (Domi 28-10): la Por Emitir editable cuya línea base del ítem cubre la fecha efectiva **por dentro** (inicio del
 * período < efectiva ≤ fin). Si la fecha es un inicio de período, si la factura ya se emitió, si va por OC, o si la línea es de consumo o
 * fue editada a mano, no hay tramo que prorratear: la rebaja rige desde el próximo inicio de período (S3-5/S3-6).
 */
export function coveringPendingLine(
	ctx: Pick<ChangeContext, 'invoices'>,
	item: Pick<ChangeItemRow, 'id'>,
	groupIds: Set<string>,
	effective: string
): { invoice: ChangeInvoiceRow; line: ChangeInvoiceLineRow } | null {
	for (const invoice of ctx.invoices.filter(isEditablePending)) {
		if (isPartialBilled(invoice)) continue;
		const line = invoice.lines.find(
			(row) =>
				row.contract_item_id === item.id &&
				groupIds.has(row.contract_item_id) &&
				(row.billing_period_start ?? '') < effective &&
				(row.billing_period_end ?? '') >= effective &&
				!isConsumptionLine(row) &&
				row.quantity_source !== 'manual'
		);

		if (line) return { invoice, line };
	}

	return null;
}

/** ¿La factura ya tiene borrador en el ERP? (`odoo_invoice_id` o `sent_to_odoo_at`). */
export const hasErpDraft = (invoice: Pick<ChangeInvoiceRow, 'odoo_invoice_id' | 'sent_to_odoo_at'>) =>
	(invoice.odoo_invoice_id !== null && invoice.odoo_invoice_id !== undefined) || Boolean(invoice.sent_to_odoo_at);

/** Tasa fijada por factura desde el 360 (`manual` o `net_exact`, lista única en `fx-rate-sources.ts`): el cambio de moneda/FX del contrato no la pisa. */
export { PER_INVOICE_FX_SOURCES };
export const hasPerInvoiceFx = (invoice: ChangeInvoiceRow) => invoice.lines.some((line) => PER_INVOICE_FX_SOURCES.has(line.fx_rate_source ?? ''));

/** Línea cuya cantidad sale de un consumo registrado (`consumption` / `estimated` o con fila en `consumption_entries`). */
export const isConsumptionLine = (line: Pick<ChangeInvoiceLineRow, 'quantity_source' | 'consumption'>) =>
	Boolean(line.consumption) || line.quantity_source === 'consumption' || line.quantity_source === 'estimated';

export const PARTIAL_BILLING_STEP = 'Edítala desde su vista rápida';
export const ERP_DRAFT_STALE_MESSAGE = 'La factura ya tiene un borrador en el ERP: elimínalo allí y restablece el borrador aquí para reenviarla';
export const ERP_DRAFT_STALE_STEP = 'Elimina el borrador en el ERP y usa "Restablecer borrador" en la factura para reenviarla';

/**
 * Recalcula una línea con consumo registrado **conservando su cantidad** (nunca la base del ítem): motor de precios con el modelo del ítem
 * (o estándar con `unitPerPeriod` si se indica, p. ej. el unitario nuevo de un cambio de precio), descuento y monto informado del consumo.
 */
export function repriceConsumptionLine(
	line: ChangeInvoiceLineRow,
	item: Pick<ChangeItemRow, 'raw'> | null,
	discountPct: number,
	unitPerPeriod: number | null
): PricedLine {
	const spec = item ? priceSpecFromRow(item.raw) : null;
	const source: QuantitySource = line.quantity_source === 'estimated' || line.consumption?.is_estimated ? 'estimated' : 'consumption';
	const options = {
		amount_override: line.consumption?.amount_override ?? null,
		// El unitario informado en el consumo del período manda sobre `unitPerPeriod` (el precio nuevo del cambio no lo pisa).
		unit_price: line.consumption?.unit_price ?? null,
		apply_item_discount: line.consumption?.apply_item_discount !== false,
		quantity_source: source,
	};
	const quantity = line.consumption?.quantity ?? line.quantity;

	if (spec && spec.model !== 'standard' && spec.model !== 'seat') return priceLine(spec, quantity, discountPct, options);
	const unit = unitPerPeriod ?? (spec ? num(spec.unit_amount) : line.unit_price);

	if (spec) return priceLine({ ...spec, unit_amount: unit }, quantity, discountPct, options);

	return priceStandardLine(unit, quantity, discountPct, options);
}

const isUnified = (invoice: ChangeInvoiceRow) => invoice.invoice_type === UNIFIED_INVOICE_TYPE && invoice.status !== 'Cancelada';

/** Configuración del contrato para el generador (mismos defaults que la activación). */
export const engineContract = (contract: ChangeContractRow, overrides: Partial<BillingEngineContract> = {}): BillingEngineContract => ({
	billing_anchor_day: contract.billing_anchor_day,
	group_invoices_by_period: contract.group_invoices_by_period !== false,
	invoice_currency: upper(contract.invoice_currency) || upper(contract.contract_currency),
	contract_currency: upper(contract.contract_currency),
	fx_invoice_policy: contract.fx_invoice_policy,
	payment_terms: cleanPaymentTerms(contract.payment_terms) ?? cleanPaymentTerms(contract.entity.payment_terms),
	fixed_invoice_rates: contract.fx_invoice_rates,
	// Multimoneda: tasas pactadas ítem → contrato (encabezado y totales en moneda de contrato).
	fixed_item_rates: contract.fx_item_rates ?? [],
	multicurrency: contract.requires_multicurrency_billing === true,
	document_type: contract.document_type,
	company: { country: contract.company.country, tax_rate: contract.company.tax_rate },
	tax_document: contract.tax_document_type_id ? { kind: contract.tax_document_type_kind, tax_rate: contract.tax_document_tax_rate ?? null } : null,
	entity_country: contract.entity.country,
	description_template: contract.invoice_description_template ?? null,
	description_context: { contract_number: contract.contract_number, client_name: contract.entity.legal_name },
	description_max_chars: contract.description_max_chars ?? null,
	...overrides,
});

/** Día de ciclo efectivo del contrato (guardado o el del primer recurrente de ciclo del contrato; §9.3.9: los de ciclo propio no cuentan). */
export const anchorDayOf = (contract: ChangeContractRow, items: ChangeItemRow[]): number => {
	const saved = Number(contract.billing_anchor_day);

	if (Number.isInteger(saved) && saved >= 1 && saved <= 31) return saved;
	const live = liveRecurring(items);
	const contractCycle = live.filter((item) => !validAnchorDay(item.billing_anchor_day));
	const first = (contractCycle.length ? contractCycle : live)
		.map((item) => item.start_date)
		.filter((date): date is string => Boolean(date))
		.sort()[0];

	return first ? Number(first.slice(8, 10)) : 1;
};

/** Ítem nuevo al formato del generador (precio estándar fijo). */
export const engineItemFromNew = (item: NewItemRow): BillingEngineItem => ({
	key: item.key,
	product_id: item.product_id,
	product_name: item.product_name,
	account: item.account,
	quantity: item.quantity,
	unit_price: item.unit_price ?? num(item.annual_unit_price) / 12,
	discount_value: item.discount_value,
	discount_type: item.discount_type,
	billing_frequency: item.billing_frequency,
	billing_method: item.billing_method,
	start_date: item.start_date,
	term_months: item.term_months,
	end_date: item.end_date,
	is_recurring: item.is_recurring,
	final_price: item.final_price,
	price: item.price_spec ?? null,
	currency: item.currency,
	billing_anchor_day: item.billing_anchor_day ?? null,
	...(item.consumption?.length ? { consumption: item.consumption } : {}),
});

/** Ítem existente al formato del generador (solo lo que necesita `itemPeriods`/`nextPeriodStart`; con su ciclo propio, §9.3.9). */
export const engineShape = (item: ChangeItemRow) => ({
	start_date: item.start_date ?? '',
	end_date: item.end_date,
	term_months: num(item.term_months),
	billing_frequency: item.billing_frequency ?? 'Mensual',
	billing_method: item.billing_method ?? 'Anticipado',
	billing_anchor_day: validAnchorDay(item.billing_anchor_day),
});

/** Día de ciclo con que se factura un ítem existente: el propio (§9.3.9) o el del contrato. */
export const anchorOfItem = (item: Pick<ChangeItemRow, 'billing_anchor_day'>, contractAnchor: number) =>
	validAnchorDay(item.billing_anchor_day) ?? contractAnchor;

/** Ítem nuevo como fila del contrato (para `items_after`, grupos y MRR). */
const asItemRow = (item: NewItemRow): ChangeItemRow => {
	const unit = item.unit_price ?? num(item.annual_unit_price) / 12;
	const pct = item.discount_type === 'Porcentaje' ? item.discount_value : 0;
	const monthly = REMOVAL_CATEGORIES.has(item.categoria)
		? round2(item.final_price / item.term_months)
		: round2(unit * item.quantity * (1 - pct / 100));
	const frequency = BILLING_FREQUENCY_MONTHS[item.billing_frequency as keyof typeof BILLING_FREQUENCY_MONTHS] ?? 1;

	return {
		id: item.key,
		product_id: item.product_id,
		product_name: item.product_name,
		account: item.account,
		item_type: item.item_type,
		categoria: item.categoria,
		unit_of_measure: item.unit_of_measure,
		quantity: item.quantity,
		unit_price: round6(unit),
		price_entry_mode: item.price_entry_mode,
		annual_unit_price: item.annual_unit_price,
		discount_type: item.discount_type,
		discount_value: item.discount_value,
		monthly_price: monthly,
		billing_period_price: round2(monthly * frequency),
		price: item.price,
		final_price: item.final_price,
		term_months: item.term_months,
		billing_frequency: item.billing_frequency,
		billing_method: item.billing_method,
		is_recurring: item.is_recurring,
		start_date: item.start_date,
		end_date: item.end_date,
		booking_date: item.booking_date,
		churn_date: null,
		related_item_id: item.related_item_id,
		renews_item_id: item.renews_item_id,
		renewed_by_item_id: null,
		auto_renew: item.auto_renew,
		currency: item.currency,
		price_id: item.price_id,
		billing_anchor_day: item.billing_anchor_day ?? null,
		adjustment_kind: item.adjustment_kind ?? null,
		resulting_unit_price: item.resulting_unit_price ?? null,
		resulting_discount_pct: item.resulting_discount_pct ?? null,
		raw: {},
	};
};

const previewOf = (item: ChangeItemRow, key?: string): PreviewItem => ({
	item_id: key ? null : item.id,
	key,
	product_name: item.product_name,
	account: item.account,
	categoria: item.categoria,
	quantity: item.quantity,
	unit_price: item.unit_price,
	monthly_price: item.monthly_price,
	is_recurring: item.is_recurring !== false,
	start_date: item.start_date,
	end_date: item.end_date,
	related_item_id: item.related_item_id,
	renews_item_id: item.renews_item_id,
});

const monthsCount = (from: string, to: string) => {
	const [fy, fm] = from.split('-').map(Number);
	const [ty, tm] = to.split('-').map(Number);

	return Math.max(0, (ty - fy) * 12 + (tm - fm)) + 1;
};

/**
 * Identificador tributario normalizado para buscar duplicados (misma regla que el directorio de clientes:
 * `lower(regexp_replace(tax_id, '[^0-9kK]', '', 'g'))`).
 */
export const normalizeTaxId = (taxId: string | null | undefined) =>
	String(taxId ?? '')
		.replace(/[^0-9kK]/g, '')
		.toLowerCase();

/** Mensaje de un tipo diferido (400) o null si está construido. */
export const deferredMessage = (type: string): string | null =>
	(DEFERRED_CHANGE_TYPES as readonly string[]).includes(type) ? DEFERRED_MESSAGES[type as (typeof DEFERRED_CHANGE_TYPES)[number]] : null;

// ------------------------------------------------------------------ constructor del plan

/** Opciones internas del plan (no vienen del body). */
export interface PlanOptions {
	/** Pacto que se materializa (`…/scheduled-changes/:changeId/apply`): valor a usar, su disparo y la marca en el evento. */
	scheduled_change?: {
		id: string;
		value: number;
		kind: ScheduledChangeRow['kind'];
		trigger: ScheduledChangeRow['trigger'];
		/** Fecha del pacto que se aplica (`on_date` / la próxima de `every_n_months`). */
		effective_date: string | null;
		interval_months: number | null;
	};
	/**
	 * Cambio futuro "desde el mes" (Domi 13-11): inicio propio por ítem (`item_id → fecha`), su primer inicio de período en o después de
	 * la fecha del pacto. Sin esto todos partían en la fecha del ítem más temprano y los de otro ciclo quedaban prorrateados.
	 */
	item_effective_dates?: Record<string, string>;
	/**
	 * Ítems ya renovados que todavía tienen períodos por facturar (la renovación automática corre 30 días antes del fin): un cambio
	 * futuro agregado después también les aplica hasta su fin, además de aplicar al ítem de la renovación.
	 */
	renewed_item_ids?: string[];
	/**
	 * `scheduled_change_revert`: cambio programado aplicado que se deshace, el evento que lo aplicó y los ítems que creó esa aplicación
	 * (`metadata.created_items` del evento). Lo arma `ContractScheduledChangesService.revert`; sin esto el cambio se bloquea.
	 */
	revert?: { scheduled_change_id: string; event_id: string | null; item_ids: string[] };
}

/** Descuento puntual retirado de una línea Por Emitir mientras se planifica (`Planner.holdOneOff`). */
interface HeldOneOff {
	invoice: ChangeInvoiceRow;
	line: ChangeInvoiceLineRow;
	subline: OneOffSubline;
	/** Monto (positivo) a descontar de la línea. */
	amount: number;
	original: Pick<ChangeInvoiceLineRow, 'subtotal' | 'discount_pct' | 'tax_amount' | 'total' | 'pricing_breakdown'>;
}

/**
 * Compensación de un cobro en exceso retirada de una línea Por Emitir mientras se planifica (`Planner.holdCompensation`): la línea
 * vuelve en memoria a la cantidad y el unitario del período, y `settleCompensations` la reduce de nuevo sobre el valor final.
 */
interface HeldCompensation {
	invoice: ChangeInvoiceRow;
	line: ChangeInvoiceLineRow;
	info: Pick<CompensationInfo, 'item_id' | 'periods' | 'mode' | 'count'>;
	/** Neto (positivo) que la línea deja de facturar. */
	amount: number;
	/** Hay que escribir la línea aunque ningún planificador la haya tocado (compensación nueva o ampliada). */
	write: boolean;
	original: Pick<ChangeInvoiceLineRow, 'quantity' | 'unit_price' | 'subtotal' | 'tax_amount' | 'total' | 'pricing_breakdown'>;
}

class Planner {
	readonly blockers: ChangeBlocker[] = [];
	readonly warnings: ChangeWarning[] = [];
	readonly ops: WriteOp[] = [];
	readonly errors: CodedFieldError[] = [];
	readonly added: PreviewItem[] = [];
	readonly adjusted: PreviewItem[] = [];
	readonly ended: ChangePreview['items']['ended'] = [];
	readonly updatedInvoices: ChangePreview['invoices']['updated'] = [];
	readonly createdInvoices: PreviewInvoice[] = [];
	readonly cancelledInvoices: ChangePreview['invoices']['cancelled'] = [];
	readonly creditNotes: ChangePreview['invoices']['credit_notes'] = [];
	itemsAfter: ChangeItemRow[];
	contractSet: Record<string, unknown> = {};
	bypassEndDate = false;
	mrrDelta = 0;
	rsmFromMonth: string | null = null;
	/** Multimoneda: tasas que agrega el propio cambio (ya en `ops`), para el generador y el MRR/TCV del preview. */
	extraInvoiceRates: FxPeriodRate[] = [];
	extraItemRates: FxPeriodRate[] = [];
	/** Multimoneda: el cambio enciende/apaga el flag (`set_multicurrency`). */
	multicurrencyAfter: boolean | null = null;
	/** `contract_cancel` (§9.3.1): decisión por factura (`emit`/`keep` = no se toca; `cancel`/`void` = regla de la baja). */
	readonly invoiceDecisions = new Map<string, InvoiceDecisionAction>();
	/** `contract_cancel` con decisión `cancel`: las líneas editadas a mano también se quitan (entran a la misma decisión, §9.3.1). */
	forceManual = false;
	/** Corrección del modelo de precio: las líneas rehechas vuelven a su misma Por Emitir, también si su fecha de emisión ya pasó. */
	mergeIntoPast = false;
	/** Tramo previo de un aumento (clave del ítem nuevo → Por Emitir): va a la factura cuya línea actualiza el mismo cambio. */
	cycleTargets = new Map<string, string>();
	/**
	 * Línea de un producto que el cambio rehace (clave del ítem que la genera + inicio del período → Por Emitir que ya cobraba ese
	 * período): vuelve a esa misma factura, sin mirar su fecha de emisión (F22, Ransa Ecuador 21-12: una Por Emitir reprogramada a otro mes).
	 */
	private readonly periodTargets = new Map<string, string>();
	/** Texto de la línea del producto (clave del ítem nuevo → línea de referencia) para las líneas que el cambio le agrega (`productGlosa`). */
	glosaBases = new Map<string, GlosaBase>();
	/** Ítems de ciclo propio (§9.3.9), existentes y nuevos (`new:N`): `mergeTarget` solo los funde con PE de la misma fecha exacta. */
	readonly ownCycleKeys = new Set<string>();
	/** Campos opcionales del preview que agrega cada tipo (decisiones, sugerencias, pactos, tasas extendidas, ramas de reactivación). */
	readonly extras: Partial<ChangePreview> = {};
	/** Pausas después del cambio (§9.3.3): estado derivado y MRR del preview; `pause` agrega y `resume` cierra. */
	pausesAfter: StatusPause[];
	private counter = 0;
	/** Facturas como estaban antes del cambio (el plan muta `ctx.invoices`): el "antes" de la vista previa por factura. */
	private readonly invoicesBefore: Map<string, ChangeInvoiceRow>;
	/** Encabezados ya marcados para recálculo (una sola vez por factura). */
	private readonly headersTouched = new Map<string, { before: number; lines: number; change: string }>();
	/** Por Emitir facturadas por OC que el cambio habría tocado y deja como están (aviso `partial_billing_skipped`). */
	private readonly partialSkipped = new Map<string, ChangeInvoiceRow>();
	/**
	 * Descuentos puntuales y compensaciones de cobro en exceso de las Por Emitir, retirados mientras se planifica (16-11): cada planificador
	 * calcula sobre la línea sin ellos (desde cero o en proporción, da igual) y `settleOneOffs` los vuelve a aplicar sobre el valor nuevo.
	 * Así ningún cambio pisa en silencio el descuento ni el ajuste de una línea. Son dos cosas distintas: el descuento puntual es un
	 * descuento (`discount_pct`); la compensación no lo es (la línea lleva menos cantidad o menor unitario).
	 */
	private readonly heldOneOffs = new Map<string, HeldOneOff>();
	private readonly heldCompensations = new Map<string, HeldCompensation>();

	constructor(
		readonly ctx: ChangeContext,
		readonly req: ContractChangeRequestDto,
		readonly type: ChangeType,
		readonly options: PlanOptions = {}
	) {
		this.itemsAfter = ctx.items.map((item) => ({ ...item }));
		this.invoicesBefore = new Map(ctx.invoices.map((invoice) => [invoice.id, { ...invoice, lines: invoice.lines.map((line) => ({ ...line })) }]));
		this.pausesAfter = (ctx.pauses ?? []).map((pause) => ({ ...pause }));
		for (const invoice of ctx.invoices.filter(isEditablePending))
			for (const line of invoice.lines) {
				this.holdCompensation(invoice, line);
				this.holdOneOff(invoice, line);
			}
		for (const item of ctx.items) if (validAnchorDay(item.billing_anchor_day)) this.ownCycleKeys.add(item.id);
		// Pacto que se materializa: tiene que seguir programado (otro apply concurrente o un skip/cancel lo cierran).
		const pact = options.scheduled_change ? (ctx.scheduled_changes ?? []).find((row) => row.id === options.scheduled_change!.id) : null;

		if (options.scheduled_change && (!pact || pact.status !== 'scheduled'))
			this.block(
				'scheduled_change_not_scheduled',
				`El pacto ya no está programado (${pact?.status ?? 'no existe'}): no se vuelve a aplicar`,
				'Revisa el historial de pactos del contrato'
			);
	}

	get effective() {
		return this.req.effective_date;
	}
	get change(): ContractChangeDto {
		return this.req.change;
	}

	block(code: string, message: string, nextStep: string | null = null) {
		if (!this.blockers.some((blocker) => blocker.code === code && blocker.message === message))
			this.blockers.push({ code, message, next_step: nextStep });
	}
	warn(code: string, message: string) {
		if (!this.warnings.some((warning) => warning.code === code && warning.message === message)) this.warnings.push({ code, message });
	}
	error(field: string, message: string, code?: string) {
		this.errors.push({ field, message, ...(code ? { code } : {}) });
	}

	/** Multimoneda vigente después del cambio (el guardado o el que enciende/apaga el propio cambio). */
	get multicurrency(): boolean {
		return this.multicurrencyAfter ?? this.ctx.contract.requires_multicurrency_billing === true;
	}

	/** Contrato para el generador con lo que agrega el cambio (tasas nuevas y el flag). */
	engineContractAfter(): BillingEngineContract {
		const contract = this.ctx.contract;

		return engineContract(contract, {
			// Día de ciclo efectivo del contrato (guardado o el de sus ítems vivos): sin él, el generador lo deduce solo de los ítems
			// nuevos y un ajuste desde el 14 quedaba con ciclo del 14 en vez de prorratear hasta el ciclo del contrato (Brightcell 08-10).
			billing_anchor_day: anchorDayOf(contract, this.ctx.items),
			fixed_invoice_rates: [...contract.fx_invoice_rates, ...this.extraInvoiceRates],
			fixed_item_rates: [...(contract.fx_item_rates ?? []), ...this.extraItemRates],
			multicurrency: this.multicurrency,
		});
	}

	/** Un monto de un ítem en moneda de contrato (ΔMRR de eventos, multimoneda §5); sin conversión o en la moneda del contrato, igual. */
	toContract(amount: number, currency: string | null | undefined, date: string): number {
		const conversion = this.conversion();

		if (!conversion || !currency || upperCode(currency) === conversion.contract_currency) return amount;

		return toContractCurrency(amount, currency, conversion.contract_currency, conversion.item_rates, date);
	}

	/** Conversión a moneda de contrato para MRR/TCV (solo multimoneda; sin flag, los montos ya están en moneda de contrato). */
	conversion(): ContractConversion | null {
		return this.multicurrency || this.ctx.contract.requires_multicurrency_billing === true
			? conversionOf(this.ctx.contract, this.extraItemRates)
			: null;
	}
	newKey() {
		this.counter += 1;

		return `new:${this.counter}`;
	}
	touchRsm(monthIso: string) {
		const first = month(monthIso);

		if (!this.rsmFromMonth || first < this.rsmFromMonth) this.rsmFromMonth = first;
	}

	// ---- estado y guardas comunes

	/** Estado mostrado hoy; bloquea si el tipo no lo admite. */
	assertState(): ContractDerivedStatus {
		const status = deriveContractStatus(this.ctx.contract.status, this.ctx.items, this.ctx.today, this.ctx.pauses);
		const allowed = ALLOWED_STATES[this.type];

		if (!allowed.includes(status)) {
			this.block(
				'not_active',
				`El contrato está ${STATUS_LABELS[status]}: este cambio se admite en ${allowed.map((state) => STATUS_LABELS[state]).join(', ')}`,
				status === 'cancelled' ? 'Reactivar el contrato (cuando exista) o crear uno nuevo' : null
			);
		}

		return status;
	}

	/** Fecha en período cerrado → `period_closed` (guard de ítems al insertar con `start_date <= cutoff`). */
	assertOpenPeriod(date: string, what = 'La fecha efectiva') {
		const cutoff = this.ctx.contract.cutoff_date;

		if (cutoff && date <= cutoff)
			this.block('period_closed', `${what} (${date}) cae en un período cerrado (cierre al ${cutoff})`, REOPEN_PERIOD_STEP);
	}

	findItem(itemId: string, field: string): ChangeItemRow | null {
		const item = this.ctx.items.find((row) => row.id === itemId);

		if (!item) this.error(field, 'El ítem no pertenece al contrato');

		return item ?? null;
	}

	assertRemovable(item: ChangeItemRow, allowRenewed = false) {
		if (item.churn_date || REMOVAL_CATEGORIES.has(item.categoria ?? '')) {
			this.block(
				'item_already_churned',
				`"${item.product_name}" ya tiene una baja registrada${item.churn_date ? ` (desde el ${item.churn_date})` : ''}`
			);

			return false;
		}
		if (item.renewed_by_item_id && !allowRenewed) {
			this.block('item_already_renewed', `"${item.product_name}" ya fue renovado: la baja o el cambio se hace sobre el ítem de la renovación`);

			return false;
		}

		return true;
	}

	// ---- ítems

	insertItem(item: NewItemRow) {
		this.ops.push({ kind: 'insert_item', item });
		const row = asItemRow(item);

		if (validAnchorDay(item.billing_anchor_day)) this.ownCycleKeys.add(item.key);
		this.itemsAfter.push(row);
		this.added.push(previewOf(row, item.key));
		this.touchRsm(item.start_date);

		return row;
	}

	churnItem(item: ChangeItemRow, timing: 'early' | 'non_renewal', monthly: number) {
		this.ops.push({ kind: 'update_item', item_id: item.id, set: { churn_date: this.effective, churn_monthly_amount: monthly } });
		const after = this.itemsAfter.find((row) => row.id === item.id)!;

		after.churn_date = this.effective;
		this.ended.push({ item_id: item.id, churn_date: this.effective, timing });
		this.touchRsm(timing === 'non_renewal' && item.end_date ? addDays(item.end_date, 1) : this.effective);
	}

	// ---- facturas Por Emitir (cambio mínimo, F3)

	/** Facturada por OC (§3.7b): fija en el calendario; se omite y se lista en `partial_billing_skipped`. */
	skipPartial(invoice: ChangeInvoiceRow): boolean {
		if (!isPartialBilled(invoice)) return false;
		this.partialSkipped.set(invoice.id, invoice);

		return true;
	}

	/** Avisos agregados al cierre: facturas por OC omitidas y Por Emitir tocadas que ya tienen borrador en el ERP (no bloquean). */
	private closeInvoiceWarnings() {
		const label = (invoice: ChangeInvoiceRow) => invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`;

		if (this.partialSkipped.size) {
			const list = [...this.partialSkipped.values()].map(label).join(', ');

			this.warnings.push({
				code: 'partial_billing_skipped',
				message: `${this.partialSkipped.size === 1 ? 'La factura' : 'Las facturas'} ${list} ${
					this.partialSkipped.size === 1 ? 'está facturada' : 'están facturadas'
				} por OC: el cambio no ${this.partialSkipped.size === 1 ? 'la' : 'las'} toca (edítala desde su vista rápida)`,
				next_step: PARTIAL_BILLING_STEP,
			});
		}
		const touched = new Set<string>();

		for (const op of this.ops) {
			if ('invoice_id' in op) touched.add(op.invoice_id);
			if (op.kind === 'create_invoices') op.merge_into.forEach((id) => id && touched.add(id));
			if (op.kind === 'update_invoices_fields' || op.kind === 'update_invoices_document') op.invoice_ids.forEach((id) => touched.add(id));
			if (op.kind === 'update_invoices_fx') op.targets.forEach((target) => touched.add(target.invoice_id));
		}
		const stale = this.ctx.invoices.filter((invoice) => touched.has(invoice.id) && invoice.status === PENDING_STATUS && hasErpDraft(invoice));

		if (stale.length)
			this.warnings.push({
				code: 'erp_draft_stale',
				message: `${ERP_DRAFT_STALE_MESSAGE} (${stale.map(label).join(', ')})`,
				next_step: ERP_DRAFT_STALE_STEP,
			});
	}

	private touchHeader(invoice: ChangeInvoiceRow, change: string) {
		const touched = this.headersTouched.get(invoice.id);

		if (touched) {
			touched.lines += 1;
			if (!touched.change.includes(change)) touched.change = `${touched.change} · ${change}`;
		} else this.headersTouched.set(invoice.id, { before: invoice.subtotal, lines: 1, change });
	}

	/** Una línea editada a mano (spec facturas §3.4) no se quita ni se reescribe: se informa con `manual_edit_kept` y queda como está. */
	private keepManual(invoice: ChangeInvoiceRow, line: ChangeInvoiceLineRow): boolean {
		if (line.quantity_source !== 'manual' || this.forceManual) return false;
		this.warn(
			'manual_edit_kept',
			`La factura ${invoice.invoice_number ?? invoice.issue_date ?? invoice.id} tiene la línea "${line.description ?? line.id}" editada a mano: el cambio no la toca (ajústala desde la factura)`
		);

		return true;
	}

	deleteLine(invoice: ChangeInvoiceRow, line: ChangeInvoiceLineRow) {
		if (this.keepManual(invoice, line)) return;
		this.ops.push({ kind: 'delete_line', invoice_id: invoice.id, line_id: line.id });
		invoice.lines = invoice.lines.filter((row) => row.id !== line.id);
		this.touchHeader(invoice, 'línea quitada');
		// El neto vigente de la PE sigue a sus líneas (una línea que se suma después parte de él); multimoneda lo recalcula el encabezado.
		if (this.ctx.contract.requires_multicurrency_billing !== true)
			invoice.subtotal = round2(
				invoice.subtotal - line.subtotal + (this.heldOneOffs.get(line.id)?.amount ?? 0) + (this.heldCompensations.get(line.id)?.amount ?? 0)
			);
	}

	updateLine(invoice: ChangeInvoiceRow, line: ChangeInvoiceLineRow, values: ChangeLineAmounts, change: string) {
		if (this.keepManual(invoice, line)) return;
		this.ops.push({ kind: 'update_line', invoice_id: invoice.id, line_id: line.id, values });
		line.quantity = values.quantity;
		line.unit_price = values.unit_price;
		line.subtotal = values.subtotal;
		line.tax_amount = values.tax_amount;
		line.total = values.total;
		if (values.billing_period_end) line.billing_period_end = values.billing_period_end;
		if (values.billing_period_start) line.billing_period_start = values.billing_period_start;
		this.touchHeader(invoice, change);
	}

	// ---- marcas de la línea: descuento puntual y compensación de cobro en exceso

	/** Retira de la línea en memoria su descuento puntual y lo guarda para reaplicarlo al cierre. */
	private holdOneOff(invoice: ChangeInvoiceRow, line: ChangeInvoiceLineRow) {
		const one = oneOffOf(line.pricing_breakdown);

		if (!one) return;
		const { total, ...subline } = one;
		const amount = round2(-total);
		const subtotal = round2(line.subtotal + amount);
		const tax = round2((subtotal * invoice.tax_rate) / 100);

		this.heldOneOffs.set(line.id, {
			invoice,
			line,
			subline,
			amount,
			original: {
				subtotal: line.subtotal,
				discount_pct: line.discount_pct,
				tax_amount: line.tax_amount,
				total: line.total,
				pricing_breakdown: line.pricing_breakdown ?? null,
			},
		});
		line.subtotal = subtotal;
		line.discount_pct = num(subline.base_discount_pct ?? line.discount_pct);
		line.tax_amount = tax;
		line.total = round2(subtotal + tax);
		line.pricing_breakdown = (line.pricing_breakdown ?? []).filter((row) => !isOneOffSubline(row));
		if (!line.pricing_breakdown.length) line.pricing_breakdown = null;
	}

	/** Descuento puntual retirado de una línea Por Emitir (su monto positivo); null si la línea no lleva. */
	heldOneOff(lineId: string): { amount: number } | null {
		const held = this.heldOneOffs.get(lineId);

		return held ? { amount: held.amount } : null;
	}

	/**
	 * Retira de la línea en memoria la compensación de un cobro en exceso: la línea vuelve a la cantidad y el unitario del período (lo que
	 * valdría sin el ajuste) y se guarda cuánto compensa para reducirla de nuevo al cierre.
	 */
	private holdCompensation(invoice: ChangeInvoiceRow, line: ChangeInvoiceLineRow) {
		const marker = compensationOf(line.pricing_breakdown);

		if (!marker) return;
		const info = marker.compensation;
		const amount = round2(num(info.amount));
		const subtotal = round2(line.subtotal + amount);
		const tax = round2((subtotal * invoice.tax_rate) / 100);

		this.heldCompensations.set(line.id, {
			invoice,
			line,
			info: { item_id: info.item_id, periods: info.periods ?? [], mode: info.mode, count: info.count ?? null },
			amount,
			write: false,
			original: {
				quantity: line.quantity,
				unit_price: line.unit_price,
				subtotal: line.subtotal,
				tax_amount: line.tax_amount,
				total: line.total,
				pricing_breakdown: line.pricing_breakdown ?? null,
			},
		});
		line.quantity = num(info.base_quantity);
		line.unit_price = num(info.base_unit_price);
		line.subtotal = subtotal;
		line.tax_amount = tax;
		line.total = round2(subtotal + tax);
		line.pricing_breakdown = withoutCompensation(line.pricing_breakdown);
	}

	/** Neto que una línea Por Emitir ya deja de facturar por compensar un cobro en exceso (0 si no compensa). */
	heldCompensation(lineId: string): number {
		return this.heldCompensations.get(lineId)?.amount ?? 0;
	}

	/**
	 * Compensa en una línea Por Emitir un cobro en exceso de períodos ya emitidos (baja con fecha anterior a lo emitido). No es un
	 * descuento: `settleCompensations` deja la línea con menos cantidad (`quantity`) o con menor unitario (`unit_price`). Si la línea ya
	 * compensaba otro cobro en exceso, se suman.
	 */
	addCompensation(
		invoice: ChangeInvoiceRow,
		line: ChangeInvoiceLineRow,
		amount: number,
		periods: CompensationPeriod[],
		itemId: string,
		mode: CompensationMode,
		count: CompensationInfo['count']
	) {
		const held = this.heldCompensations.get(line.id);

		if (held) {
			held.amount = round2(held.amount + amount);
			held.info = { ...held.info, periods: [...held.info.periods, ...periods], count: null };
			held.write = true;

			return;
		}
		this.heldCompensations.set(line.id, {
			invoice,
			line,
			info: { item_id: itemId, periods, mode, count: count ?? null },
			amount: round2(amount),
			write: true,
			original: {
				quantity: line.quantity,
				unit_price: line.unit_price,
				subtotal: line.subtotal,
				tax_amount: line.tax_amount,
				total: line.total,
				pricing_breakdown: line.pricing_breakdown ?? null,
			},
		});
	}

	/**
	 * Vuelve a aplicar las compensaciones retiradas (`holdCompensation`) sobre el valor final de cada línea: la misma cantidad de neto,
	 * expresada en menos cantidad o en menor unitario (tope: el neto de la línea). La línea que nadie tocó vuelve a quedar como estaba,
	 * sin operación. Una compensación que se pierde (la línea se quita) o que ya no cabe completa avisa con el saldo: nunca desaparece
	 * en silencio.
	 */
	private settleCompensations() {
		for (const [lineId, held] of this.heldCompensations) {
			const { invoice, line, info } = held;
			const label = invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`;

			this.heldCompensations.delete(lineId);
			if (!invoice.lines.includes(line)) {
				this.warn(
					'compensation_lost',
					`La factura ${label} compensaba ${money(held.amount)} de un cobro en exceso de períodos ya emitidos y este cambio quita esa línea: ese saldo queda sin compensar (corrígelo con una nota de crédito o vuelve a registrar la baja)`
				);
				continue;
			}
			const opIndex = this.ops.reduce((last, op, index) => (op.kind === 'update_line' && op.line_id === line.id ? index : last), -1);

			if (opIndex < 0 && !held.write) {
				Object.assign(line, held.original);
				continue;
			}
			const op = opIndex >= 0 ? (this.ops[opIndex] as Extract<WriteOp, { kind: 'update_line' }>) : null;
			const values: ChangeLineAmounts = op?.values ?? {
				quantity: num(line.quantity),
				unit_price: num(line.unit_price),
				discount_pct: num(line.discount_pct),
				subtotal: line.subtotal,
				tax_amount: line.tax_amount,
				total: line.total,
			};
			const base = { quantity: num(values.quantity), unit_price: num(values.unit_price), subtotal: values.subtotal };
			const result = applyCompensation(base, held.amount, info.mode);

			if (held.amount - base.subtotal >= 0.005)
				this.warn(
					'compensation_reduced',
					`La factura ${label} compensaba ${money(held.amount)} de un cobro en exceso de períodos ya emitidos y la línea queda en ${money(base.subtotal)}: ${money(round2(held.amount - base.subtotal))} quedan sin compensar (corrígelo con una nota de crédito o vuelve a registrar la baja)`
				);
			const tax = round2((result.subtotal * invoice.tax_rate) / 100);
			const rest = withoutCompensation(values.pricing_breakdown ?? held.original.pricing_breakdown) ?? [];
			const marker =
				result.amount > 0
					? compensationMarker({
							...info,
							base_quantity: base.quantity,
							base_unit_price: base.unit_price,
							units: result.units,
							amount: result.amount,
						})
					: null;
			const breakdown = marker ? [...rest, marker] : rest;
			const item = this.itemOf(line.contract_item_id);
			const periodStart = values.billing_period_start ?? line.billing_period_start;
			const periodEnd = values.billing_period_end ?? line.billing_period_end;
			// Glosa: la compensación nueva (o una línea que el cambio reescribe con glosa propia) cierra con su nota.
			const description =
				marker && item && periodStart && periodEnd && (held.write || values.description)
					? lineGlosa(this.ctx.contract, item, {
							start: periodStart,
							end: periodEnd,
							quantity: result.quantity,
							unit_price: result.unit_price,
							amount: result.subtotal,
							note: compensationNote([marker]),
						})
					: values.description;
			const settled: ChangeLineAmounts = {
				...values,
				quantity: result.quantity,
				unit_price: result.unit_price,
				subtotal: result.subtotal,
				tax_amount: tax,
				total: round2(result.subtotal + tax),
				pricing_breakdown: breakdown,
				...(description ? { description } : {}),
			};

			if (op) op.values = settled;
			else {
				this.ops.push({ kind: 'update_line', invoice_id: invoice.id, line_id: line.id, values: settled });
				this.touchHeader(invoice, 'ajuste por cobro en exceso');
			}
			line.quantity = result.quantity;
			line.unit_price = result.unit_price;
			line.subtotal = result.subtotal;
			line.tax_amount = tax;
			line.total = settled.total;
			line.pricing_breakdown = breakdown.length ? breakdown : null;
		}
	}

	/**
	 * Reaplica las marcas retiradas de las líneas Por Emitir sobre su valor final: primero la compensación de un cobro en exceso
	 * (`settleCompensations`) y después el descuento puntual (un % sobre el neto nuevo; un monto, el mismo, con tope en el neto de la
	 * línea). La línea que nadie tocó vuelve a quedar como estaba, sin operación.
	 */
	settleOneOffs() {
		this.settleCompensations();
		for (const [lineId, held] of this.heldOneOffs) {
			const { invoice, line, subline } = held;
			const label = invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`;

			this.heldOneOffs.delete(lineId);
			if (!invoice.lines.includes(line)) continue;
			const opIndex = this.ops.reduce((last, op, index) => (op.kind === 'update_line' && op.line_id === line.id ? index : last), -1);

			if (opIndex < 0) {
				Object.assign(line, held.original);
				continue;
			}
			const op = this.ops[opIndex] as Extract<WriteOp, { kind: 'update_line' }>;
			const values = op.values;
			const base = values.subtotal;
			const wanted =
				subline.one_off_type === 'pct' && subline.one_off_value !== undefined && subline.one_off_value !== null
					? round2((base * num(subline.one_off_value)) / 100)
					: held.amount;
			const amount = Math.max(0, Math.min(wanted, base));

			if (wanted - amount >= 0.005)
				this.warn(
					'one_off_discount_reduced',
					`El descuento puntual de la factura ${label} (${money(wanted)}) supera el valor nuevo de la línea (${money(base)}): queda en ${money(amount)}`
				);
			const subtotal = round2(base - amount);
			const gross = values.quantity * values.unit_price;
			const tax = round2((subtotal * invoice.tax_rate) / 100);
			const rest = (values.pricing_breakdown ?? held.original.pricing_breakdown ?? []).filter((row) => !isOneOffSubline(row));
			const applied: OneOffSubline | null = amount > 0 ? { ...subline, amount: -amount, base_discount_pct: num(values.discount_pct) } : null;
			const breakdown = applied ? [...rest, applied] : rest;
			const settled: ChangeLineAmounts = {
				...values,
				discount_pct: gross > 0 ? round6((1 - subtotal / gross) * 100) : values.discount_pct,
				subtotal,
				tax_amount: tax,
				total: round2(subtotal + tax),
				pricing_breakdown: breakdown,
			};

			op.values = settled;
			line.subtotal = subtotal;
			line.discount_pct = settled.discount_pct;
			line.tax_amount = tax;
			line.total = settled.total;
			line.pricing_breakdown = breakdown.length ? breakdown : null;
		}
	}

	/** Cierra los encabezados tocados: recalcula (o cancela si quedó sin líneas) y arma `invoices.updated/cancelled`. */
	closeHeaders(note: string) {
		this.settleOneOffs();
		// PE que reciben líneas nuevas del generador (F3): aunque se queden sin sus líneas viejas no se cancelan.
		const mergedInto = new Set(
			this.ops.flatMap((op) => (op.kind === 'create_invoices' ? op.merge_into.filter((id): id is string => Boolean(id)) : []))
		);

		for (const [invoiceId, touched] of this.headersTouched) {
			const invoice = this.ctx.invoices.find((row) => row.id === invoiceId)!;
			const after = round2(invoice.lines.reduce((sum, line) => sum + line.subtotal, 0));
			const merged = this.updatedInvoices.find((entry) => entry.id === invoiceId);

			if (merged) {
				// Ya figura como destino de líneas nuevas: una sola fila en el preview (antes = el original, después = con todo).
				this.ops.push({ kind: 'recompute_header', invoice_id: invoiceId, cancel_if_empty: false, note });
				merged.subtotal_before = touched.before;
				merged.lines_changed += touched.lines;
				merged.change = `${touched.change} · ${merged.change}`;
				continue;
			}
			if (invoice.lines.length === 0 && !mergedInto.has(invoiceId)) {
				this.ops.push({ kind: 'cancel_invoice', invoice_id: invoiceId, note });
				this.cancelledInvoices.push({ id: invoiceId, invoice_number: invoice.invoice_number, issue_date: invoice.issue_date });
			} else {
				this.ops.push({ kind: 'recompute_header', invoice_id: invoiceId, cancel_if_empty: false, note });
				this.updatedInvoices.push({
					id: invoiceId,
					invoice_number: invoice.invoice_number,
					issue_date: invoice.issue_date,
					lines_changed: touched.lines,
					subtotal_before: touched.before,
					subtotal_after: after,
					change: touched.change,
				});
			}
		}
		this.headersTouched.clear();
	}

	/**
	 * Cuenta del prorrateo de una línea de tramo parcial dentro de un ciclo (02-11, Carelis): días del tramo, días del ciclo y el unitario
	 * mensual del que sale el de la línea. null en un período completo, en varios ciclos o sin ítem.
	 */
	private prorationOf(itemId: string | null | undefined, start: string | null | undefined, end: string | null | undefined, unitPrice: number) {
		const item = this.itemOf(itemId);

		if (!item || !start || !end || end < start) return null;
		const months = monthsBetween(start, end, anchorOfItem(item, anchorDayOf(this.ctx.contract, this.ctx.items)));

		if (!(months > 0) || months >= 1) return null;
		const days = diffDays(start, end) + 1;
		// El unitario de la línea viene redondeado a 6 decimales: al deshacer el prorrateo, 38,499999 es 38,50.
		const monthly = unitPrice / months;

		return {
			days,
			cycle_days: Math.round(days / months),
			monthly_unit_price: Math.abs(monthly - round2(monthly)) < 5e-5 ? round2(monthly) : round6(monthly),
		};
	}

	private itemOf(itemId: string | null | undefined) {
		if (!itemId) return null;

		return this.itemsAfter.find((item) => item.id === itemId) ?? this.ctx.items.find((item) => item.id === itemId) ?? null;
	}

	/**
	 * Una factura afectada como factura (vista previa §5): líneas antes → después desde los `ops` del plan (`update_line`, `delete_line`
	 * y las líneas del generador que se funden en ella) sobre la copia previa al cambio. `subtotalAfter` null = se anula.
	 */
	invoiceDetail(invoiceId: string, subtotalAfter: number | null): ChangeInvoiceDetail | null {
		const before = this.invoicesBefore.get(invoiceId);

		if (!before) return null;
		const cancelled = subtotalAfter === null;
		const updates = new Map<string, ChangeLineAmounts>();
		const deleted = new Set<string>();
		const merged: PreviewLine[] = [];

		for (const op of this.ops) {
			if (op.kind === 'update_line' && op.invoice_id === invoiceId) updates.set(op.line_id, op.values);
			if (op.kind === 'delete_line' && op.invoice_id === invoiceId) deleted.add(op.line_id);
			if (op.kind === 'create_invoices')
				op.merge_into.forEach((target, index) => target === invoiceId && merged.push(...op.invoices[index].lines));
		}
		const contractCurrency = before.contract_currency;
		const lines: ChangeInvoiceDetailLine[] = before.lines.map((line) => {
			const item = this.itemOf(line.contract_item_id);
			const was = {
				quantity: num(line.quantity),
				unit_price: num(line.unit_price),
				discount_pct: num(line.discount_pct),
				subtotal: num(line.subtotal),
			};
			const base = {
				key: line.id,
				product_name: item?.product_name ?? null,
				account: item?.account ?? null,
				description: line.description,
				currency: line.currency ?? contractCurrency,
				fx: line.fx ?? null,
				fx_rate_source: line.fx_rate_source ?? null,
				billing_period_start: line.billing_period_start,
				billing_period_end: line.billing_period_end,
			};

			if (cancelled || deleted.has(line.id)) return { ...base, ...was, status: 'removed' as const, before: was };
			const values = updates.get(line.id);

			if (!values) return { ...base, ...was, status: 'same' as const, before: null, proration: null };
			const now = {
				quantity: num(values.quantity),
				unit_price: num(values.unit_price),
				discount_pct: num(values.discount_pct ?? line.discount_pct),
				subtotal: num(values.subtotal),
			};
			const changed =
				now.quantity !== was.quantity ||
				now.unit_price !== was.unit_price ||
				now.discount_pct !== was.discount_pct ||
				now.subtotal !== was.subtotal;

			return {
				...base,
				...now,
				billing_period_start: values.billing_period_start ?? line.billing_period_start,
				billing_period_end: values.billing_period_end ?? line.billing_period_end,
				status: changed ? ('changed' as const) : ('same' as const),
				before: changed ? was : null,
				proration: changed
					? this.prorationOf(
							line.contract_item_id,
							values.billing_period_start ?? line.billing_period_start,
							values.billing_period_end ?? line.billing_period_end,
							now.unit_price
						)
					: null,
			};
		});

		for (const line of merged)
			lines.push({
				key: `${line.item_key}|${line.billing_period_start}`,
				product_name: line.product_name,
				account: this.itemOf(line.item_key)?.account ?? null,
				description: line.description,
				quantity: line.quantity,
				unit_price: line.unit_price,
				discount_pct: num(line.discount_pct),
				subtotal: line.subtotal,
				currency: line.currency ?? contractCurrency,
				fx: line.fx ?? null,
				fx_rate_source: line.fx_rate_source ?? null,
				billing_period_start: line.billing_period_start,
				billing_period_end: line.billing_period_end,
				status: 'added',
				before: null,
				proration: this.prorationOf(line.item_key, line.billing_period_start, line.billing_period_end, line.unit_price),
			});
		const totals = (subtotal: number, tax: number) => ({ subtotal: round2(subtotal), tax: round2(tax), total: round2(subtotal + tax) });
		const beforeTotals = totals(num(before.subtotal), num(before.vat));
		const afterTotals = cancelled ? null : totals(subtotalAfter, (subtotalAfter * num(before.tax_rate)) / 100);
		const invoiceCurrency = upper(before.invoice_currency) || null;
		const converts =
			Boolean(invoiceCurrency) &&
			invoiceCurrency !== upper(contractCurrency) &&
			before.fx !== null &&
			this.ctx.contract.requires_multicurrency_billing !== true;
		const periods = lines.filter((line) => line.status !== 'removed' || cancelled);

		return {
			document_type: before.document_type,
			issue_date: before.issue_date,
			due_date: before.due_date,
			billing_period_start:
				periods
					.map((line) => line.billing_period_start)
					.filter((day): day is string => Boolean(day))
					.sort()[0] ?? null,
			billing_period_end:
				periods
					.map((line) => line.billing_period_end)
					.filter((day): day is string => Boolean(day))
					.sort()
					.at(-1) ?? null,
			contract_currency: contractCurrency,
			invoice_currency: before.invoice_currency,
			fx: before.fx,
			tax_rate: num(before.tax_rate),
			lines,
			before: beforeTotals,
			after: afterTotals,
			invoice_currency_amounts: converts
				? {
						before: before.total_invoice ?? round2(beforeTotals.total * num(before.fx)),
						after: afterTotals ? round2(afterTotals.total * num(before.fx)) : null,
					}
				: null,
		};
	}

	/** NC espejo como factura: las líneas acreditadas (la parte `ratio` de cada línea original) y sus totales (positivos). */
	creditNoteDetail(invoiceId: string): ChangeInvoiceDetail | null {
		const op = this.ops.find((candidate) => candidate.kind === 'credit_note' && candidate.mirrors.id === invoiceId);

		if (!op || op.kind !== 'credit_note') return null;
		const original = this.invoicesBefore.get(invoiceId) ?? op.mirrors;
		const lines: ChangeInvoiceDetailLine[] = op.lines.map(({ line, ratio, period_start }) => {
			const item = this.itemOf(line.contract_item_id);
			const subtotal = round2(num(line.subtotal) * ratio);

			return {
				key: line.id,
				product_name: item?.product_name ?? null,
				account: item?.account ?? null,
				description: line.description,
				quantity: num(line.quantity),
				unit_price: round6(num(line.unit_price) * ratio),
				discount_pct: num(line.discount_pct),
				subtotal,
				currency: line.currency ?? original.contract_currency,
				fx: line.fx ?? null,
				fx_rate_source: line.fx_rate_source ?? null,
				billing_period_start: period_start,
				billing_period_end: line.billing_period_end,
				status: 'added',
				before: null,
			};
		});
		const subtotal = round2(lines.reduce((sum, line) => sum + line.subtotal, 0));
		const tax = round2((subtotal * num(original.tax_rate)) / 100);

		return {
			document_type: 'NC',
			issue_date: null,
			due_date: null,
			billing_period_start:
				lines
					.map((line) => line.billing_period_start)
					.filter((day): day is string => Boolean(day))
					.sort()[0] ?? null,
			billing_period_end:
				lines
					.map((line) => line.billing_period_end)
					.filter((day): day is string => Boolean(day))
					.sort()
					.at(-1) ?? null,
			contract_currency: original.contract_currency,
			invoice_currency: original.invoice_currency,
			fx: original.fx,
			tax_rate: num(original.tax_rate),
			lines,
			before: null,
			after: { subtotal, tax, total: round2(subtotal + tax) },
			invoice_currency_amounts: null,
		};
	}

	/**
	 * Unificadas con líneas de los ítems en el rango (Brightcell 10-11, Domi: todo cambio se refleja solo en la unificada). Por Emitir sin
	 * borrador en el ERP → aviso `unified_resync` (pregunta en la vista previa): el cambio se aplica a las facturas de origen (que cuentan
	 * como Por Emitir, `isOriginOfEditableUnified`) y el servicio re-copia la unificada en la misma transacción. Con borrador en el ERP →
	 * bloqueo `unified_invoice_in_erp`. Emitida → en el contrato principal es una emitida más (NC espejo); en un contrato secundario su
	 * origen está inactivo y bloquea `unified_issued` (la NC se hace desde la unificada).
	 */
	assertNoUnified(itemIds: Set<string>, from: string) {
		const affects = (invoice: ChangeInvoiceRow) =>
			invoice.lines.some((line) => line.contract_item_id && itemIds.has(line.contract_item_id) && (line.billing_period_end ?? '') >= from);
		const noticed = new Set<string>();
		const notice = (unifiedId: string, label: string, state: UnifiedState) => {
			if (noticed.has(unifiedId)) return;
			noticed.add(unifiedId);
			if (state === 'editable')
				this.warn(
					'unified_resync',
					`¿Agregar este cambio a la factura unificada ${label}? Al confirmar, el cambio se aplica a las facturas de origen y la unificada se actualiza sola, conservando OC, fecha y glosas`
				);
			else if (state === 'in_erp')
				this.block(
					'unified_invoice_in_erp',
					`La factura unificada ${label} ya está como borrador en el ERP e incluye líneas de los ítems afectados desde el ${from}`,
					'Elimina el borrador en el ERP y usa "Restablecer borrador del ERP" en la unificada; después aplica el cambio'
				);
			else
				this.block(
					'unified_issued',
					`La factura unificada ${label} ya se emitió e incluye líneas de los ítems afectados desde el ${from}`,
					'Lo emitido se corrige con nota de crédito desde la unificada, en el contrato principal'
				);
		};

		for (const invoice of this.ctx.invoices.filter(isUnified)) {
			if (!affects(invoice)) continue;
			const label = unifiedLabel(invoice.invoice_number, invoice.issue_date);

			if (invoice.status !== PENDING_STATUS || !invoice.is_active) continue; // emitida: camino de siempre en el contrato principal
			notice(invoice.id, label, invoice.odoo_invoice_id ? 'in_erp' : 'editable');
		}
		// Orígenes: por sus líneas en el rango o porque el planner ya las tocó (quitar una línea la saca de `lines` antes de llegar aquí).
		const touched = (invoice: ChangeInvoiceRow) =>
			this.headersTouched.has(invoice.id) || this.updatedInvoices.some((entry) => entry.id === invoice.id);

		for (const invoice of this.ctx.invoices) {
			if (!invoice.consolidated_into_invoice_id || !invoice.unified_state || !(affects(invoice) || touched(invoice))) continue;
			notice(invoice.consolidated_into_invoice_id, unifiedLabel(invoice.unified_number, invoice.unified_issue_date), invoice.unified_state);
		}
	}

	/**
	 * Baja de un ítem en sus facturas: en Por Emitir se quita solo su línea con período ≥ fecha (y se prorratea por días la que
	 * contiene la fecha, cortes U5); emitidas con período ≥ fecha → NC espejo exacto de la original (ROADMAP #10).
	 */
	removeItemFromInvoices(item: ChangeItemRow, from: string, label: string) {
		for (const invoice of this.ctx.invoices) {
			const lines = invoice.lines.filter(
				(line) => line.contract_item_id === item.id && line.billing_period_end && line.billing_period_end >= from
			);

			if (!lines.length) continue;
			// `contract_cancel` (§9.3.1): emitir completa / conservar sin NC no tocan la factura; la facturada por OC con `cancel` se cancela entera aparte.
			const decision = this.invoiceDecisions.get(invoice.id);

			if (decision === 'emit' || decision === 'keep') continue;
			if (isEditablePending(invoice)) {
				if (decision === 'cancel' && isPartialBilled(invoice)) continue;
				if (this.skipPartial(invoice)) continue;
				for (const line of lines) {
					const start = line.billing_period_start ?? line.billing_period_end!;

					if (start >= from) {
						this.deleteLine(invoice, line);
						continue;
					}
					// Consumo registrado del período: la cantidad es lo realmente usado; no se prorratea ni se reinicia (queda como está).
					if (isConsumptionLine(line)) {
						this.warn(
							'consumption_line_kept',
							`La factura ${invoice.invoice_number ?? invoice.issue_date ?? invoice.id} lleva el consumo registrado de "${line.description ?? line.id}" (${line.quantity}): se conserva sin prorratear`
						);
						continue;
					}
					// Período que contiene la fecha: se cobra lo servido (días exactos), fin del período = fecha − 1.
					const total = diffDays(start, line.billing_period_end!) + 1;
					const served = diffDays(start, from);
					const ratio = served / total;
					const subtotal = round2(line.subtotal * ratio);
					const tax = round2((subtotal * invoice.tax_rate) / 100);

					this.updateLine(
						invoice,
						line,
						{
							quantity: line.quantity,
							unit_price: round6(line.unit_price * ratio),
							discount_pct: line.discount_pct,
							subtotal,
							tax_amount: tax,
							total: round2(subtotal + tax),
							billing_period_end: addDays(from, -1),
							description_suffix: ` (ajustada por ${label}: ${served}/${total} días, hasta ${addDays(from, -1)})`,
						},
						'línea prorrateada por días'
					);
				}
			} else if (isIssued(invoice)) {
				// La parte no consumida se acredita sobre lo que queda de cada línea después de las NC de descuento vigentes (nunca dos veces lo mismo).
				const mirror = lines
					.map((line) => {
						const start = line.billing_period_start ?? line.billing_period_end!;
						const periodStart = start > from ? start : from;
						const total = diffDays(start, line.billing_period_end!) + 1;
						const credited = diffDays(periodStart, line.billing_period_end!) + 1;
						const timeRatio = total > 0 ? credited / total : 1;
						const remaining = line.subtotal > 0 ? Math.max(0, line.subtotal - num(line.previously_credited)) / line.subtotal : 1;

						return { line, ratio: timeRatio * remaining, period_start: periodStart };
					})
					.filter((entry) => entry.ratio > 0);
				const amount = round2(mirror.reduce((sum, entry) => sum + entry.line.subtotal * entry.ratio, 0));

				if (amount <= 0) continue;
				this.ops.push({
					kind: 'credit_note',
					mirrors: invoice,
					lines: mirror,
					note: `NC por ${label} del contrato; factura original ${invoice.invoice_number ?? invoice.id}`,
				});
				this.creditNotes.push({
					mirrors_invoice_id: invoice.id,
					mirrors_invoice_number: invoice.invoice_number,
					total: round2(amount * (1 + invoice.tax_rate / 100)),
					currency: invoice.invoice_currency,
					fx: invoice.fx,
				});
				if (invoice.status !== 'Pagada') {
					this.warn(
						'unpaid_invoice_prorated',
						`La factura ${invoice.invoice_number ?? invoice.id} está ${invoice.status} y recibe una nota de crédito por ${invoice.invoice_currency ?? ''} ${money(amount)} neto`
					);
				}
			}
		}
	}

	/**
	 * MF-b / Huecos #4b: filas del motor de precios (una en `single`, una por tramo en `per_tier`, con su `pricing_breakdown`) que reemplazan
	 * las del ítem en una Por Emitir (las viejas ya se quitaron con `deleteLine`). Se escriben como líneas del generador fundidas en esa PE.
	 */
	mergePricedLines(invoice: ChangeInvoiceRow, generated: PreviewInvoice, change: string) {
		const added = round2(generated.lines.reduce((sum, line) => sum + line.subtotal, 0));
		const multicurrency = this.ctx.contract.requires_multicurrency_billing === true;
		const after = round2(invoice.subtotal + (multicurrency ? generated.subtotal : added));
		const merged = this.updatedInvoices.find((entry) => entry.id === invoice.id);

		if (merged) {
			merged.lines_changed += generated.lines.length;
			merged.subtotal_after = after;
		} else
			this.updatedInvoices.push({
				id: invoice.id,
				invoice_number: invoice.invoice_number,
				issue_date: invoice.issue_date,
				lines_changed: generated.lines.length,
				subtotal_before: invoice.subtotal,
				subtotal_after: after,
				change,
			});
		invoice.subtotal = after;
		this.touchRsm(generated.billing_period_start);
		this.ops.push({ kind: 'create_invoices', invoices: [generated], fixed_rates: [null], merge_into: [invoice.id] });
	}

	/** Facturas del generador para ítems nuevos: bloqueo por tasa fija faltante, tramo inicial suelto y fusión con PE del mes (F3). */
	addGeneratedInvoices(items: NewItemRow[], firstPeriod: 'cycle' | 'immediate') {
		if (!items.length) return;
		const contract = this.ctx.contract;
		const engine = generateInvoices({ contract: this.engineContractAfter(), items: items.map(engineItemFromNew) });
		const contractCurrency = upper(contract.contract_currency);
		const invoiceCurrency = upper(contract.invoice_currency) || contractCurrency;
		// Multimoneda: la valorización es por línea (cada par con su tasa); los bloqueos van por par (`fx_missing`).
		const perLine = engine.fx_missing !== undefined;
		const usesFixedFx = !perLine && contract.fx_invoice_policy === 'fixed' && invoiceCurrency !== contractCurrency;

		for (const missing of engine.fx_missing ?? []) {
			if (missing.purpose === 'invoice')
				this.warn(
					'fixed_fx_without_rate',
					`Falta la tasa fija ${missing.from_currency} → ${missing.to_currency} para facturar desde el ${missing.period_start} · se carga antes de emitir`
				);
			else
				this.block(
					MULTICURRENCY_CODES.item_fx_rate_missing,
					`Falta la tasa pactada ${missing.from_currency} → ${missing.to_currency} (métricas) desde el ${missing.period_start}`,
					'Agrega la tasa ítem → contrato del par en fx_item_rates'
				);
		}
		let invoices = engine.invoices;
		let stubs = new Set<number>();

		// Las líneas que un cambio agrega a un producto llevan el texto de la línea de ese producto, con su propio período.
		for (const invoice of invoices)
			for (const line of invoice.lines) {
				const base = this.glosaBases.get(line.item_key);
				const text = base ? productGlosa(base, line.billing_period_start, line.billing_period_end) : null;

				if (text) line.description = text;
			}

		if (firstPeriod === 'immediate') ({ invoices, stubs } = splitImmediateStubs(invoices, items, contract));
		const fittedWarning = engine.description_fitted_lines
			? descriptionFittedWarning(engine.description_fitted_lines, contract.description_max_chars ?? null)
			: null;

		// El tramo suelto (S3-17) nunca se fusiona: es una factura propia el día de inicio del ítem.
		// Una línea que el cambio rehace vuelve a la factura que ya cobraba su período (F22); el resto sigue la regla del mes.
		const mergeInto = invoices.map((invoice, index) =>
			stubs.has(index) ? null : (this.cycleTarget(invoice) ?? this.periodTarget(invoice) ?? this.mergeTarget(invoice))
		);

		// Tasa fija (Domi 08-10): avisa, no bloquea (la tasa se exige al emitir), y en UN solo aviso. Las líneas que se suman a una Por Emitir
		// heredan su tasa (S6-2, F3) y no cuentan; los avisos por período del generador se reemplazan por este resumen.
		for (const warning of engine.warnings) {
			if (/^Tipo de cambio fijo: no hay tasa /.test(warning)) continue;
			this.warn(warning === fittedWarning ? DESCRIPTION_FITTED_CODE : 'generator', warning);
		}
		if (usesFixedFx) {
			const withoutRate = invoices
				.filter((invoice, index) => invoice.fx === null && !mergeInto[index])
				.map((invoice) => invoice.issue_date)
				.sort();

			if (withoutRate.length) {
				const range =
					withoutRate.length === 1
						? `la del ${withoutRate[0]}`
						: `${withoutRate.length}, del ${withoutRate[0]} al ${withoutRate[withoutRate.length - 1]}`;

				this.warn(
					'fixed_fx_without_rate',
					`Tipo de cambio fijo: ${withoutRate.length === 1 ? 'una factura nueva queda' : 'facturas nuevas quedan'} sin tasa ${contractCurrency} → ${invoiceCurrency} (${range}); se carga antes de emitir`
				);
			}
		}

		for (const [index, invoice] of invoices.entries()) {
			const target = mergeInto[index];

			if (target) {
				const existing = this.ctx.invoices.find((row) => row.id === target)!;
				const before = existing.subtotal;
				const added = invoice.lines.reduce((sum, line) => sum + line.subtotal, 0);

				this.updatedInvoices.push({
					id: existing.id,
					invoice_number: existing.invoice_number,
					issue_date: existing.issue_date,
					lines_changed: invoice.lines.length,
					subtotal_before: before,
					// Multimoneda: el subtotal del generador ya está en moneda de contrato (líneas × tasa ítem → contrato).
					subtotal_after: round2(before + (perLine ? invoice.subtotal : added)),
					change: `se suma a la factura del ${existing.issue_date}`,
				});
				existing.subtotal = round2(before + (perLine ? invoice.subtotal : added));
			} else this.createdInvoices.push(invoice);
			this.touchRsm(invoice.billing_period_start);
		}
		this.ops.push({
			kind: 'create_invoices',
			invoices,
			fixed_rates: invoices.map((invoice) => (usesFixedFx && invoice.fx !== null ? invoice.fx : null)),
			merge_into: mergeInto,
		});
	}

	/**
	 * `reactivate` (ramas anular/revertir, §9.3.2): rehace las Por Emitir del ítem desde `from` con el generador, solo por los días que
	 * ninguna factura vigente cubre (emitidas no anuladas y Por Emitir; una NC vigente descubre sus días). Un período cubierto en parte
	 * (la PE prorrateada por la baja) recibe una línea por el resto, en proporción a sus días. Emisión = la del período o hoy si ya pasó.
	 */
	restoreItemBilling(
		item: ChangeItemRow,
		from: string,
		cancelledCreditNotes: Set<string>,
		/**
		 * `until`: fin con que se genera un ítem sin término (horizonte, `planHorizonExtension`); `note`: texto del tramo parcial;
		 * `through`: último día que se rehace (`item_update` con fecha de inicio: solo el tramo que cambia, nunca un período posterior).
		 */
		options: { until?: string; note?: string; through?: string } = {}
	): PreviewInvoice[] {
		const end = options.until ?? item.end_date;

		if (!item.start_date || !end) return [];
		const engine = generateInvoices({
			contract: this.engineContractAfter(),
			items: [
				{
					key: item.id,
					product_id: item.product_id,
					product_name: item.product_name ?? 'Producto',
					account: item.account,
					quantity: num(item.quantity),
					unit_price: num(item.unit_price ?? num(item.annual_unit_price) / 12),
					discount_value: num(item.discount_value),
					discount_type: item.discount_type,
					billing_frequency: item.billing_frequency ?? 'Mensual',
					billing_method: item.billing_method ?? 'Anticipado',
					start_date: item.start_date,
					term_months: options.until ? monthsCeil(item.start_date, end) : item.term_months,
					end_date: end,
					is_recurring: item.is_recurring !== false,
					final_price: item.final_price,
					price: priceSpecFromRow(item.raw),
					currency: item.currency,
					billing_anchor_day: validAnchorDay(item.billing_anchor_day),
				},
			],
		});
		const covered = new Set<string>();
		const days = (start: string, end: string) => {
			const list: string[] = [];

			for (let day = start; day <= end; day = addDays(day, 1)) list.push(day);

			return list;
		};

		for (const invoice of this.ctx.invoices) {
			if (invoice.status === 'Cancelada' || !invoice.is_active || invoice.voided || /^(NC|ND)$/i.test(invoice.document_type ?? '')) continue;
			for (const line of invoice.lines)
				if (line.contract_item_id === item.id && line.billing_period_start && line.billing_period_end)
					days(line.billing_period_start, line.billing_period_end).forEach((day) => covered.add(day));
		}
		for (const invoice of this.ctx.invoices) {
			if (
				!/^NC$/i.test(invoice.document_type ?? '') ||
				invoice.status === 'Cancelada' ||
				!invoice.is_active ||
				cancelledCreditNotes.has(invoice.id)
			)
				continue;
			for (const line of invoice.lines)
				if (line.contract_item_id === item.id && line.billing_period_start && line.billing_period_end && line.billing_period_start >= from)
					days(line.billing_period_start, line.billing_period_end).forEach((day) => covered.delete(day));
		}
		const restored: PreviewInvoice[] = [];

		for (const invoice of engine.invoices) {
			const lines: PreviewInvoice['lines'] = [];

			for (const line of invoice.lines) {
				if (line.billing_period_end < from) continue;
				const periodDays = days(line.billing_period_start, line.billing_period_end);
				const runs: Array<[string, string]> = [];

				for (const day of periodDays) {
					if (day < from || covered.has(day) || (options.through && day > options.through)) continue;
					const last = runs[runs.length - 1];

					if (last && addDays(last[1], 1) === day) last[1] = day;
					else runs.push([day, day]);
				}
				for (const [start, end] of runs) {
					const ratio = (diffDays(start, end) + 1) / periodDays.length;

					if (ratio === 1) {
						lines.push(line);
						continue;
					}
					const subtotal = round2(line.subtotal * ratio);
					const tax = round2((subtotal * invoice.tax_rate) / 100);

					lines.push({
						...line,
						description: `${line.description} (${options.note ?? 'reactivado'}: ${start} a ${end})`,
						unit_price: round6(line.unit_price * ratio),
						subtotal,
						tax_amount: tax,
						total: round2(subtotal + tax),
						billing_period_start: start,
						billing_period_end: end,
						prorated: true,
						prorated_days: diffDays(start, end) + 1,
						...(line.amounts_invoice_currency
							? {
									amounts_invoice_currency: {
										unit_price: round6(line.amounts_invoice_currency.unit_price * ratio),
										subtotal: round2(line.amounts_invoice_currency.subtotal * ratio),
										tax: round2(line.amounts_invoice_currency.tax * ratio),
										total: round2(line.amounts_invoice_currency.total * ratio),
									},
								}
							: {}),
					});
				}
			}
			if (!lines.length) continue;
			const subtotal = round2(lines.reduce((sum, line) => sum + line.subtotal, 0));
			const tax = round2(lines.reduce((sum, line) => sum + line.tax_amount, 0));
			const issueDate = invoice.issue_date < this.ctx.today ? this.ctx.today : invoice.issue_date;
			const terms = cleanPaymentTerms(this.ctx.contract.payment_terms) ?? cleanPaymentTerms(this.ctx.contract.entity.payment_terms);

			restored.push({
				...invoice,
				issue_date: issueDate,
				due_date: computeDueDate(issueDate, terms, this.ctx.contract.company.country),
				billing_period_start: lines.map((line) => line.billing_period_start).sort()[0],
				billing_period_end: lines
					.map((line) => line.billing_period_end)
					.sort()
					.reverse()[0],
				lines,
				subtotal,
				tax,
				total: round2(subtotal + tax),
				amounts_invoice_currency: invoice.fx !== null && engine.fx_missing === undefined ? undefined : invoice.amounts_invoice_currency,
			});
		}

		return restored;
	}

	/**
	 * Facturas rehechas por `restoreItemBilling` (de uno o varios ítems): juntas por fecha de emisión si el contrato agrupa, fusionadas con
	 * una PE vigente del mes (F3) o creadas.
	 */
	addRestoredInvoices(invoices: PreviewInvoice[], change = 'se suma lo reactivado') {
		if (!invoices.length) return;
		const together = this.ctx.contract.group_invoices_by_period !== false;
		const byDate = new Map<string, PreviewInvoice>();
		const restored: PreviewInvoice[] = [];

		for (const invoice of [...invoices].sort((a, b) => a.issue_date.localeCompare(b.issue_date))) {
			const same = together ? byDate.get(invoice.issue_date) : undefined;

			if (!same) {
				const copy = { ...invoice, lines: [...invoice.lines] };

				byDate.set(invoice.issue_date, copy);
				restored.push(copy);
				continue;
			}
			same.lines.push(...invoice.lines);
			same.subtotal = round2(same.subtotal + invoice.subtotal);
			same.tax = round2(same.tax + invoice.tax);
			same.total = round2(same.subtotal + same.tax);
			same.billing_period_start = [same.billing_period_start, invoice.billing_period_start].sort()[0];
			same.billing_period_end = [same.billing_period_end, invoice.billing_period_end].sort().reverse()[0];
			same.amounts_invoice_currency = undefined;
		}
		const fixed = this.ctx.contract.fx_invoice_policy === 'fixed' && this.ctx.contract.requires_multicurrency_billing !== true;
		const mergeInto = restored.map((invoice) => this.mergeTarget(invoice));

		for (const [index, invoice] of restored.entries()) {
			const target = mergeInto[index];

			if (target) {
				const existing = this.ctx.invoices.find((row) => row.id === target)!;
				const before = existing.subtotal;

				existing.subtotal = round2(before + invoice.subtotal);
				this.updatedInvoices.push({
					id: existing.id,
					invoice_number: existing.invoice_number,
					issue_date: existing.issue_date,
					lines_changed: invoice.lines.length,
					subtotal_before: before,
					subtotal_after: existing.subtotal,
					change: `${change} a la factura del ${existing.issue_date}`,
				});
			} else this.createdInvoices.push(invoice);
			this.touchRsm(invoice.billing_period_start);
		}
		this.ops.push({
			kind: 'create_invoices',
			invoices: restored,
			fixed_rates: restored.map((invoice) => (fixed && invoice.fx !== null && invoice.fx !== 1 ? invoice.fx : null)),
			merge_into: mergeInto,
		});
	}

	/**
	 * Anota que la línea `line` de `invoice`, que el cambio quita para rehacerla, vuelve a esa factura cuando el generador la cree de nuevo
	 * para el ítem `itemKey` (el mismo ítem en una corrección; el que lo continúa en un cambio de modelo). Solo sirve si el período de la
	 * línea no cambia: con otro modo de cobro u otra frecuencia no se anota y rige la regla del mes (`mergeTarget`).
	 */
	keepPeriodInvoice(itemKey: string, invoice: ChangeInvoiceRow, line: ChangeInvoiceLineRow) {
		if (line.billing_period_start) this.periodTargets.set(`${itemKey}|${line.billing_period_start}`, invoice.id);
	}

	/**
	 * Por Emitir a la que vuelve una factura generada cuyas líneas son todas de un período que el cambio rehace (`periodTargets`): la que
	 * ya cobraba ese período del producto, aunque se haya reprogramado a otro mes o su emisión ya haya pasado. null si las líneas no
	 * comparten destino o la factura ya no recibe líneas (moneda o documento distintos, facturada por OC): sigue la regla del mes.
	 */
	periodTarget(invoice: PreviewInvoice): string | null {
		if (!this.periodTargets.size) return null;
		const targets = new Set(invoice.lines.map((line) => this.periodTargets.get(`${line.item_key}|${line.billing_period_start}`) ?? null));
		const [targetId] = [...targets];

		if (targets.size !== 1 || !targetId) return null;
		const row = this.ctx.invoices.find((candidate) => candidate.id === targetId);

		return row &&
			isEditablePending(row) &&
			!isPartialBilled(row) &&
			upper(row.invoice_currency) === upper(invoice.currency) &&
			(row.document_type ?? 'FACTURA') === invoice.document_type
			? row.id
			: null;
	}

	/**
	 * Por Emitir a la que va una factura generada cuyas líneas son todas el tramo previo de un aumento con destino (`cycleTargets`): la
	 * misma factura cuya línea del producto actualiza el cambio, sin mirar su fecha de emisión. null si las líneas no comparten destino o
	 * la factura ya no recibe líneas (moneda o documento distintos, facturada por OC): sigue la regla del mes (`mergeTarget`).
	 */
	cycleTarget(invoice: PreviewInvoice): string | null {
		const targets = new Set(invoice.lines.map((line) => this.cycleTargets.get(line.item_key) ?? null));
		const [targetId] = [...targets];

		if (targets.size !== 1 || !targetId) return null;
		const row = this.ctx.invoices.find((candidate) => candidate.id === targetId);

		return row &&
			isEditablePending(row) &&
			!isPartialBilled(row) &&
			upper(row.invoice_currency) === upper(invoice.currency) &&
			(row.document_type ?? 'FACTURA') === invoice.document_type
			? row.id
			: null;
	}

	/** ¿La Por Emitir es de ciclo propio? (todas sus líneas de ítem son de ítems con día de ciclo propio, §9.3.9). */
	isOwnCyclePending(invoice: ChangeInvoiceRow): boolean {
		const itemLines = invoice.lines.filter((line) => line.contract_item_id);

		return itemLines.length > 0 && itemLines.every((line) => this.ownCycleKeys.has(line.contract_item_id!));
	}

	/**
	 * PE activa del mismo receptor, moneda, tipo de documento y mes de emisión (S3-13); solo si el contrato agrupa juntas. Ciclo propio
	 * (§9.3.9): una factura con líneas de ciclo propio solo se funde con una PE de la **misma fecha de emisión**; una de ciclo del
	 * contrato no se funde con una PE de ciclo propio.
	 */
	mergeTarget(invoice: PreviewInvoice): string | null {
		const contract = this.ctx.contract;

		if (contract.group_invoices_by_period === false) return null;
		const ownCycle = invoice.lines.some((line) => this.ownCycleKeys.has(line.item_key));
		const candidates = this.ctx.invoices
			.filter(isEditablePending)
			.filter(
				(row) =>
					(row.client_entity_id ?? contract.client_entity_id) === contract.client_entity_id &&
					upper(row.invoice_currency) === upper(invoice.currency) &&
					(row.document_type ?? 'FACTURA') === invoice.document_type &&
					(row.issue_date ?? '').slice(0, 7) === invoice.issue_date.slice(0, 7) &&
					(this.mergeIntoPast || (row.issue_date ?? '') >= this.ctx.today) &&
					(ownCycle ? row.issue_date === invoice.issue_date : !this.isOwnCyclePending(row))
			)
			.sort((a, b) => (a.issue_date ?? '').localeCompare(b.issue_date ?? ''));
		// Una facturada por OC no recibe líneas: la nueva va a otra Por Emitir del mes o a una factura propia.
		const target = candidates.find((row) => !isPartialBilled(row)) ?? null;

		candidates
			.filter((row) => isPartialBilled(row) && (!target || (row.issue_date ?? '') <= (target.issue_date ?? '')))
			.forEach((row) => this.skipPartial(row));

		return target?.id ?? null;
	}

	// ---- cierre

	finish(
		event: Omit<ChangeEvent, 'items_affected' | 'new_item_keys' | 'rsm_from_month' | 'metadata'> & {
			items_affected?: string[];
			metadata?: Record<string, unknown>;
		}
	): ChangePlan {
		if (this.errors.length) throw codedValidationException(this.errors);
		// Planificadores sin facturas que cerrar: las líneas con descuento retirado vuelven a su estado (y los encabezados que falten).
		const openHeaders = this.headersTouched.size;

		this.settleOneOffs();
		if (this.headersTouched.size > openHeaders) this.closeHeaders('Ajuste por cobro en exceso');
		this.closeInvoiceWarnings();
		const { contract, items, today } = this.ctx;
		const statusBefore = deriveContractStatus(contract.status, items, today, this.ctx.pauses);
		const statusAfterRaw = typeof this.contractSet.status === 'string' ? this.contractSet.status : contract.status;
		const statusAfter = deriveContractStatus(statusAfterRaw, this.itemsAfter, today, this.pausesAfter);
		// Fin del contrato = mayor fin de los recurrentes vivos (null con alguno indefinido); sin vivos (o cancelación) se conserva el guardado.
		const latestEnd = latestContractEnd(this.itemsAfter);
		const endAfter = this.type === 'contract_cancel' || latestEnd === undefined ? contract.contract_end_date : latestEnd;
		const touchesItems = this.added.length > 0 || this.ended.length > 0 || this.adjusted.length > 0;
		const conversion = this.conversion();

		if (touchesItems) {
			this.contractSet.total_value = totalValue(this.itemsAfter, conversion);
			if (endAfter !== contract.contract_end_date) {
				this.contractSet.contract_end_date = endAfter;
				this.bypassEndDate = true;
			}
		}
		if (Object.keys(this.contractSet).length)
			this.ops.push({ kind: 'update_contract', set: this.contractSet, bypass_end_date_guard: this.bypassEndDate });

		// §9.3.3: un ítem pausado a la fecha efectiva no suma MRR (antes con las pausas guardadas, después con las del cambio).
		const mrrBefore = contractMrr(unpausedOn(items, this.ctx.pauses, this.effective), this.effective, conversion);
		const mrrAfter = contractMrr(unpausedOn(this.itemsAfter, this.pausesAfter, this.effective), this.effective, conversion);
		const cutoff = contract.cutoff_date;
		const lastMonth = this.itemsAfter
			.map((item) => item.end_date)
			.filter((date): date is string => Boolean(date))
			.sort()
			.reverse()[0];
		const pendingLines: PendingInvoiceLine[] = this.ctx.invoices.filter(isEditablePending).flatMap((invoice) =>
			invoice.lines
				.filter((line) => line.contract_item_id)
				.map((line) => ({
					invoice_id: invoice.id,
					issue_date: invoice.issue_date,
					contract_item_id: line.contract_item_id!,
					subtotal: line.subtotal,
					period_start: line.billing_period_start ?? null,
				}))
		);
		const preview: ChangePreview = {
			type: this.type,
			effective_date: this.effective,
			contract: {
				before: { mrr: mrrBefore, total_value: num(contract.total_value), end_date: contract.contract_end_date, status: statusBefore },
				after: {
					mrr: mrrAfter,
					total_value: touchesItems ? totalValue(this.itemsAfter, conversion) : num(contract.total_value),
					end_date: touchesItems ? endAfter : contract.contract_end_date,
					status: statusAfter,
				},
			},
			items: {
				added: this.added,
				adjusted: this.adjusted,
				ended: this.ended,
				groups_after: buildItemGroups(this.itemsAfter, this.effective, pendingLines),
			},
			invoices: {
				updated: this.updatedInvoices.map((entry) => ({ ...entry, detail: this.invoiceDetail(entry.id, entry.subtotal_after) })),
				created: this.createdInvoices,
				cancelled: this.cancelledInvoices.map((entry) => ({ ...entry, detail: this.invoiceDetail(entry.id, null) })),
				credit_notes: this.creditNotes.map((entry) => ({ ...entry, detail: this.creditNoteDetail(entry.mirrors_invoice_id) })),
			},
			rsm: {
				mrr_delta: round2(this.mrrDelta || mrrAfter - mrrBefore),
				momentum: this.rsmFromMonth ? event.type : null,
				first_month: this.rsmFromMonth,
				months_rebuilt: this.rsmFromMonth && lastMonth ? monthsCount(this.rsmFromMonth, month(lastMonth)) : 0,
				closed_months_skipped: this.rsmFromMonth && cutoff && cutoff >= this.rsmFromMonth ? monthsCount(this.rsmFromMonth, month(cutoff)) : 0,
			},
			warnings: this.warnings,
			blockers: this.blockers,
			can_apply: this.blockers.length === 0,
			...this.extras,
		};

		return {
			preview,
			ops: this.ops,
			items_after: this.itemsAfter,
			event: {
				...event,
				items_affected: event.items_affected ?? [
					...this.ended.map((entry) => entry.item_id),
					...this.adjusted.map((entry) => entry.item_id!).filter(Boolean),
				],
				new_item_keys: this.added.map((entry) => entry.key!).filter(Boolean),
				rsm_from_month: this.rsmFromMonth,
				metadata: {
					source: 'api_v2',
					change_type: this.type,
					origin: this.req.origin ?? { type: 'manual' },
					reason: this.req.reason ?? null,
					reason_id: this.req.reason_id ?? null,
					notes: this.req.notes ?? null,
					before: preview.contract.before,
					after: preview.contract.after,
					warnings: this.warnings.map((warning) => warning.code),
					// Pacto aplicado desde `POST /contracts/:id/scheduled-changes/:changeId/apply` (§9.3.6).
					...(this.options.scheduled_change
						? { scheduled_change_id: this.options.scheduled_change.id, trigger: `scheduled_change:${this.options.scheduled_change.id}` }
						: {}),
					...(event.metadata ?? {}),
				},
			},
		};
	}
}

/**
 * S3-17 "factura suelta inmediata": el tramo inicial de cada ítem nuevo (período que empieza en su inicio y termina antes
 * del primer ciclo) sale de la factura del ciclo y se emite aparte el día de inicio del ítem.
 */
export function splitImmediateStubs(
	invoices: PreviewInvoice[],
	items: NewItemRow[],
	contract: ChangeContractRow
): { invoices: PreviewInvoice[]; stubs: Set<number> } {
	const result: Array<PreviewInvoice & { stub?: boolean }> = [];
	const terms = cleanPaymentTerms(contract.payment_terms) ?? cleanPaymentTerms(contract.entity.payment_terms);

	for (const invoice of invoices) {
		const stubs = invoice.lines.filter((line) => {
			const item = items.find((row) => row.key === line.item_key);

			return item?.is_recurring && line.billing_period_start === item.start_date && line.billing_period_end < invoice.issue_date;
		});

		if (!stubs.length) {
			result.push(invoice);
			continue;
		}
		const rest = invoice.lines.filter((line) => !stubs.includes(line));
		const sum = (lines: PreviewInvoice['lines']) => ({
			subtotal: round2(lines.reduce((total, line) => total + line.subtotal, 0)),
			tax: round2(lines.reduce((total, line) => total + line.tax_amount, 0)),
		});

		if (rest.length) {
			const amounts = sum(rest);

			result.push({
				...invoice,
				lines: rest,
				billing_period_start: rest.map((line) => line.billing_period_start).sort()[0],
				subtotal: amounts.subtotal,
				tax: amounts.tax,
				total: round2(amounts.subtotal + amounts.tax),
				amounts_invoice_currency: undefined,
			});
		}
		const byStart = new Map<string, typeof stubs>();

		for (const line of stubs) byStart.set(line.billing_period_start, [...(byStart.get(line.billing_period_start) ?? []), line]);
		for (const [start, lines] of byStart) {
			const amounts = sum(lines);

			result.push({
				...invoice,
				stub: true,
				issue_date: start,
				due_date: computeDueDate(start, terms, contract.company.country),
				billing_period_start: start,
				billing_period_end: lines
					.map((line) => line.billing_period_end)
					.sort()
					.reverse()[0],
				lines,
				subtotal: amounts.subtotal,
				tax: amounts.tax,
				total: round2(amounts.subtotal + amounts.tax),
				amounts_invoice_currency: undefined,
			});
		}
	}

	const sorted = result.sort((a, b) => a.issue_date.localeCompare(b.issue_date));

	return {
		stubs: new Set(sorted.map((invoice, index) => (invoice.stub ? index : -1)).filter((index) => index >= 0)),
		// eslint-disable-next-line @typescript-eslint/no-unused-vars, unused-imports/no-unused-vars -- se descarta la marca interna
		invoices: sorted.map(({ stub: _stub, ...invoice }) => invoice),
	};
}

// ------------------------------------------------------------------ fórmula unificada del delta (manual §8)

export interface DeltaInput {
	current_quantity: number;
	current_mrr: number;
	new_quantity: number;
	/** Unitario **mensual** nuevo. */
	new_unit_price: number;
	discount_pct: number;
}

export interface DeltaResult {
	monthly_new: number;
	mrr_delta: number;
	categoria: 'UPSELL' | 'DOWNSELL';
	quantity: number;
	unit_price: number;
	quantity_delta: number;
}

/**
 * `mensual_nuevo = round2(q_n × p_n × (1 − desc%))`, `ΔMRR = mensual_nuevo − mensual_actual`; el signo decide UPSELL/DOWNSELL.
 * `Δq ≠ 0`: `qty = (DOWNSELL ? −Δq : +Δq)`, `unit = ΔMRR / qty`; `Δq = 0`: `qty = q_actual` (ancla), `unit = ΔMRR / q_actual`.
 * Siempre `qty × unit = ΔMRR` (STG −46,40 vs +51,20; cruzado 100 × 10 → 120 × 7).
 */
export function unifiedDelta(input: DeltaInput): DeltaResult | null {
	const monthlyNew = round2(input.new_quantity * input.new_unit_price * (1 - input.discount_pct / 100));
	const mrrDelta = round2(monthlyNew - input.current_mrr);

	if (mrrDelta === 0) return null;
	const categoria = mrrDelta > 0 ? 'UPSELL' : 'DOWNSELL';
	const quantityDelta = round6(input.new_quantity - input.current_quantity);
	const quantity = quantityDelta !== 0 ? (categoria === 'DOWNSELL' ? -quantityDelta : quantityDelta) : input.current_quantity;

	return {
		monthly_new: monthlyNew,
		mrr_delta: mrrDelta,
		categoria,
		quantity,
		unit_price: round6(mrrDelta / quantity),
		quantity_delta: quantityDelta,
	};
}

/**
 * Marca de un ajuste (EOX S02655, 29-11; `docs/cambios/tipo-de-ajuste-29-11.md`): `quantity` si cambian las unidades y el precio por unidad
 * (neto, con su descuento) sigue igual; `price` si la cantidad no cambia; `price_and_quantity` si cambian las dos. Se decide donde se crea
 * el ajuste, con los mismos valores que deciden el subtipo del evento, y se guarda en el ítem: nadie tiene que adivinarlo después.
 */
export function adjustmentKindOf(quantityDelta: number, netBefore: number, netAfter: number): AdjustmentKind {
	if (quantityDelta === 0) return 'price';

	return Math.abs(netAfter - netBefore) > 1e-6 ? 'price_and_quantity' : 'quantity';
}

/** Campos de la marca en la fila del ajuste: el tipo y, si tocó el precio, el unitario de lista y el descuento % con que queda el producto. */
export function adjustmentMark(
	kind: AdjustmentKind,
	unitPrice: number,
	discountPct: number
): Pick<NewItemRow, 'adjustment_kind' | 'resulting_unit_price' | 'resulting_discount_pct'> {
	const priced = kind !== 'quantity';

	return {
		adjustment_kind: kind,
		resulting_unit_price: priced ? round6(unitPrice) : null,
		resulting_discount_pct: priced ? Math.min(100, Math.max(0, round6(discountPct))) : null,
	};
}

/**
 * Precio neto por unidad vigente de un producto a una fecha: el que dejó el último ajuste que tocó el precio (`resulting_unit_price` y
 * `resulting_discount_pct`, explícitos desde el 29-11) o, si ninguno lo tocó, el del ítem (su unitario con su descuento %).
 */
export function currentNetUnit(
	items: Array<
		Pick<ChangeItemRow, 'id' | 'start_date' | 'end_date' | 'churn_date' | 'booking_date' | 'resulting_unit_price' | 'resulting_discount_pct'>
	>,
	item: Pick<ChangeItemRow, 'unit_price' | 'annual_unit_price' | 'discount_type' | 'discount_value'>,
	groupIds: Set<string>,
	asOf: string
): number {
	const latest = items
		.filter(
			(row) =>
				groupIds.has(row.id) &&
				row.resulting_unit_price !== null &&
				row.resulting_unit_price !== undefined &&
				!row.churn_date &&
				(row.start_date ?? '') <= asOf &&
				(!row.end_date || row.end_date >= asOf)
		)
		.sort((a, b) => `${b.start_date ?? ''}|${b.booking_date ?? ''}`.localeCompare(`${a.start_date ?? ''}|${a.booking_date ?? ''}`))[0];

	if (latest) return num(latest.resulting_unit_price) * (1 - num(latest.resulting_discount_pct) / 100);
	const pct = item.discount_type === 'Porcentaje' ? num(item.discount_value) : 0;

	return num(item.unit_price ?? num(item.annual_unit_price) / 12) * (1 - pct / 100);
}

/**
 * Precio vigente de un producto como **dato** (Domi 29-11: "el precio es un campo explícito, precio unitario y descuento"): el unitario
 * mensual de lista y el descuento % que dejó el último ajuste que tocó el precio (`resulting_*`) o, si ninguno lo tocó, los del ítem.
 *
 * Es la base de todo cálculo sobre el precio (un reajuste de 15 %, una renovación, un cambio de plazo). Antes la base era MRR ÷ cantidad,
 * y el MRR guardado va a 2 decimales: en Aragón CTR-2026-108, 6 × 1,056 UF daba 6,34 ÷ 6 = 1,056667 y el 15 % quedó en 1,22 en vez de 1,21.
 *
 * El dato solo vale si reproduce el MRR del producto (cantidad × unitario × (1 − descuento), con la holgura del redondeo a 2 decimales de
 * cada ítem). Si no lo reproduce (ajustes anteriores a la marca, o unidades sumadas a otro precio), `explicit` es false y se devuelve el
 * unitario que sí lo reproduce, MRR ÷ (cantidad × (1 − descuento del ítem)), como último recurso.
 */
export function currentListPrice(
	items: Parameters<typeof currentNetUnit>[0],
	item: Pick<ChangeItemRow, 'unit_price' | 'annual_unit_price' | 'discount_type' | 'discount_value' | 'quantity'>,
	group: { quantity: number | null; mrr: number; item_ids: string[] },
	asOf: string
): { unit: number; pct: number; explicit: boolean } {
	const groupIds = new Set(group.item_ids);
	const latest = items
		.filter(
			(row) =>
				groupIds.has(row.id) &&
				row.resulting_unit_price !== null &&
				row.resulting_unit_price !== undefined &&
				!row.churn_date &&
				(row.start_date ?? '') <= asOf &&
				(!row.end_date || row.end_date >= asOf)
		)
		.sort((a, b) => `${b.start_date ?? ''}|${b.booking_date ?? ''}`.localeCompare(`${a.start_date ?? ''}|${a.booking_date ?? ''}`))[0];
	const itemPct = item.discount_type === 'Porcentaje' ? num(item.discount_value) : 0;
	const unit = latest ? num(latest.resulting_unit_price) : num(item.unit_price ?? num(item.annual_unit_price) / 12);
	const pct = latest ? num(latest.resulting_discount_pct) : itemPct;
	const quantity = group.quantity ?? num(item.quantity);
	// Cada ítem del producto guarda su mensual a 2 decimales: medio centavo de holgura por ítem.
	const tolerance = 0.005 * group.item_ids.length + 0.005;

	if (Math.abs(quantity * unit * (1 - pct / 100) - group.mrr) <= tolerance) return { unit, pct, explicit: true };

	return { unit: quantity > 0 && itemPct < 100 ? group.mrr / (quantity * (1 - itemPct / 100)) : unit, pct: itemPct, explicit: false };
}

// ------------------------------------------------------------------ cobro en exceso de períodos emitidos (compensación)

/** Cobro en exceso de un producto en períodos ya emitidos y dónde se compensa (`change.issued_overcharge = compensate_next`). */
export interface IssuedCompensationPreview {
	item_id: string;
	product_name: string | null;
	currency: string | null;
	/** Cómo se expresa en la línea que compensa: menos cantidad (baja de cantidad) o menor precio unitario (baja de precio). */
	mode: CompensationMode;
	/** Σ cobrado de más (positivo, moneda del ítem). */
	amount: number;
	issued: Array<{
		invoice_id: string;
		invoice_number: string | null;
		issue_date: string | null;
		period_start: string;
		period_end: string;
		/** Lo emitido del producto en el período (neto de notas de crédito de descuento vigentes). */
		issued: number;
		/** Lo que debió emitirse con la rebaja desde su fecha real. */
		expected: number;
		overcharge: number;
	}>;
	compensated: Array<{
		invoice_id: string;
		invoice_number: string | null;
		issue_date: string | null;
		period_start: string | null;
		period_end: string | null;
		line_before: number;
		amount: number;
		line_after: number;
		/** Cantidad y unitario de la línea antes y después de compensar (cambia uno u otro según `mode`). */
		quantity_before: number;
		quantity_after: number;
		unit_price_before: number;
		unit_price_after: number;
	}>;
	/** Saldo que no cabe en las Por Emitir del producto (> 0 bloquea con `compensation_exceeds_pending`). */
	pending_balance: number;
}

/** " · lo cobrado de más en lo ya emitido (MXN 26.334,00) se compensa en las próximas facturas" para la descripción del evento. */
const compensationSentence = (compensations: IssuedCompensationPreview[]) => {
	const total = round2(compensations.reduce((sum, entry) => sum + entry.amount - entry.pending_balance, 0));

	return total > 0
		? ` · lo cobrado de más en lo ya emitido (${compensations[0].currency ?? ''} ${money(total)}) se compensa en las próximas facturas del mismo producto`
		: '';
};

export const COMPENSATION_BALANCE_STEP =
	'Corrige ese saldo con una nota de crédito sobre lo emitido, o renueva o extiende el contrato para tener períodos donde compensarlo';
export const COMPENSATION_UNSUPPORTED_STEP = 'Lo emitido de este producto se corrige con nota de crédito';

/**
 * ¿La factura cuenta como emitida para medir un cobro en exceso? Una emitida vigente (la unificada no: sus líneas son copia de los
 * orígenes) o el origen de una unificada ya emitida (su línea se emitió dentro de ella).
 */
export const countsAsIssuedLine = (invoice: ChangeInvoiceRow) =>
	(isIssued(invoice) && invoice.invoice_type !== UNIFIED_INVOICE_TYPE) ||
	(Boolean(invoice.consolidated_into_invoice_id) && invoice.unified_state === 'issued' && invoice.status !== 'Cancelada');

/** Último día ya emitido del ítem madre (fin del período emitido más tardío); null si no tiene emitidas. */
export const issuedFrontierOf = (ctx: Pick<ChangeContext, 'invoices'>, itemId: string): string | null =>
	ctx.invoices
		.filter(countsAsIssuedLine)
		.flatMap((invoice) => invoice.lines)
		.filter((line) => line.contract_item_id === itemId && line.billing_period_end)
		.map((line) => line.billing_period_end!)
		.sort()
		.at(-1) ?? null;

interface CompensationInput {
	/** Ítem madre del producto (el que lleva las líneas netas). */
	item: ChangeItemRow;
	groupIds: Set<string>;
	/** Fecha real desde la que rige la rebaja. */
	start: string;
	/** ΔMRR de la rebaja (negativo, moneda del ítem). */
	monthly_delta: number;
	/**
	 * Unidades que bajan al mismo precio (0 si la rebaja toca el precio): con unidades, la línea que compensa lleva menos cantidad; sin
	 * ellas, menor precio unitario.
	 */
	quantity_delta: number;
	anchor: number;
}

/**
 * Rebaja con fecha anterior a facturas ya emitidas, modo "compensar en próximas facturas" (Domi 16-11, caso S07212): mide lo cobrado de
 * más por período emitido del producto con las reglas del motor (`ΔMRR × meses` del tramo desde la fecha real, prorrateado por días a
 * mitad de período; nunca más que lo emitido sobre lo que debió emitirse) y lo compensa en las Por Emitir del **mismo producto**, en
 * orden. **No es un descuento**: lo facturado de más cubre parte de los períodos siguientes, así que la línea sale con menos cantidad
 * (baja de cantidad: 61 − 14 × 3 = 19, al mismo precio) o con menor unitario (baja de precio), sin líneas negativas
 * (`Planner.addCompensation`, `overcharge-compensation.ts`). La factura que compensa más las ya emitidas suman el total con el ajuste.
 * Si una línea no alcanza queda en 0 y el saldo pasa a la siguiente (también a las de su renovación); el saldo que no cabe bloquea
 * (`compensation_exceeds_pending`). Nunca se reparte a otros productos. Las emitidas no se tocan. Un ajuste `downsell` por factura destino.
 * Debe llamarse con las líneas Por Emitir del producto ya en su valor nuevo.
 */
function compensateIssuedOvercharge(p: Planner, input: CompensationInput, measureOnly = false): IssuedCompensationPreview | null {
	const { item, groupIds, start, anchor } = input;
	const ctx = p.ctx;
	const name = item.product_name ?? 'Producto';
	const currency = item.currency ?? ctx.contract.contract_currency;
	// Baja de cantidad → la línea que compensa lleva menos cantidad; baja solo de precio → lleva menor unitario.
	const mode: CompensationMode = input.quantity_delta > 0 ? 'quantity' : 'unit_price';
	const issuedInvoices = ctx.invoices.filter(countsAsIssuedLine);
	const groupMonthly = (date: string) => buildItemGroups(ctx.items, date).find((group) => group.item_ids.includes(item.id))?.mrr ?? 0;
	const periods = new Map<string, { invoice: ChangeInvoiceRow; start: string; end: string }>();

	for (const invoice of issuedInvoices) {
		for (const line of invoice.lines) {
			if (line.contract_item_id !== item.id || !line.billing_period_start || !line.billing_period_end) continue;
			if (line.billing_period_end < start) continue;
			if (isConsumptionLine(line)) {
				p.block(
					'compensation_not_supported',
					`"${name}" tiene consumo registrado en la factura ${invoice.invoice_number ?? invoice.issue_date ?? invoice.id}: lo cobrado de más no se calcula solo`,
					COMPENSATION_UNSUPPORTED_STEP
				);

				return null;
			}
			const key = `${line.billing_period_start}|${line.billing_period_end}`;

			if (!periods.has(key)) periods.set(key, { invoice, start: line.billing_period_start, end: line.billing_period_end });
		}
	}
	const issued: IssuedCompensationPreview['issued'] = [];
	const queue: Array<CompensationPeriod & { months: number; full: number }> = [];

	for (const period of [...periods.values()].sort((a, b) => a.start.localeCompare(b.start))) {
		const from = period.start < start ? start : period.start;
		const months = monthsBetween(from, period.end, anchor);
		const byDelta = round2(-input.monthly_delta * months);
		const billed = round2(
			issuedInvoices
				.flatMap((invoice) => invoice.lines)
				.filter(
					(line) =>
						line.contract_item_id &&
						groupIds.has(line.contract_item_id) &&
						(line.billing_period_start ?? '') >= period.start &&
						(line.billing_period_end ?? '') <= period.end
				)
				.reduce((sum, line) => sum + num(line.subtotal) - num(line.previously_credited), 0)
		);
		const head = from > period.start ? round2(groupMonthly(period.start) * monthsBetween(period.start, addDays(from, -1), anchor)) : 0;
		const expected = round2(head + round2((groupMonthly(from) + input.monthly_delta) * months));
		const overcharge = Math.max(0, Math.min(byDelta, round2(billed - expected)));

		if (overcharge < 0.005) continue;
		issued.push({
			invoice_id: period.invoice.id,
			invoice_number: period.invoice.invoice_number,
			issue_date: period.invoice.issue_date,
			period_start: from,
			period_end: period.end,
			issued: billed,
			expected,
			overcharge,
		});
		queue.push({
			invoice_id: period.invoice.id,
			invoice_number: period.invoice.invoice_number,
			period_start: from,
			period_end: period.end,
			amount: overcharge,
			months,
			full: overcharge,
		});
	}
	const amount = round2(issued.reduce((sum, row) => sum + row.overcharge, 0));

	if (!issued.length || amount <= 0) return null;
	// Solo medir (el cambio no pidió compensar): lo cobrado de más queda entero como saldo.
	if (measureOnly)
		return { item_id: item.id, product_name: item.product_name, currency, mode, amount, issued, compensated: [], pending_balance: amount };
	// Destinos: las Por Emitir del mismo producto (el ítem y sus renovaciones), en orden de período. Fuera: facturadas por OC, líneas por
	// consumo o editadas a mano y las que ya llevan un descuento puntual comercial.
	const chain = new Set<string>([item.id]);
	let cursor: ChangeItemRow | undefined = item;

	while (cursor?.renewed_by_item_id && !chain.has(cursor.renewed_by_item_id)) {
		chain.add(cursor.renewed_by_item_id);
		cursor = p.itemsAfter.find((row) => row.id === cursor!.renewed_by_item_id);
	}
	const targets = ctx.invoices
		.filter((invoice) => isEditablePending(invoice) && !isPartialBilled(invoice))
		.flatMap((invoice) =>
			invoice.lines
				.filter(
					(line) =>
						line.contract_item_id &&
						chain.has(line.contract_item_id) &&
						!isConsumptionLine(line) &&
						line.quantity_source !== 'manual' &&
						num(line.quantity) > 0 &&
						!p.heldOneOff(line.id)
				)
				.map((line) => ({ invoice, line }))
		)
		.sort(
			(a, b) =>
				(a.line.billing_period_start ?? '').localeCompare(b.line.billing_period_start ?? '') ||
				(a.invoice.issue_date ?? '').localeCompare(b.invoice.issue_date ?? '')
		);
	const compensated: IssuedCompensationPreview['compensated'] = [];
	const range = (rows: CompensationPeriod[]) => rows.map((row) => row.invoice_number ?? `del ${row.period_start}`);
	let balance = amount;

	for (const { invoice, line } of targets) {
		if (balance < 0.005) break;
		// La línea está en memoria en su valor del período (sin compensar): lo que ya compensaba se le resta para saber cuánto le queda.
		const base = { quantity: num(line.quantity), unit_price: num(line.unit_price), subtotal: line.subtotal };
		const already = p.heldCompensation(line.id);
		const before = applyCompensation(base, already, mode);
		const capacity = before.subtotal;
		const take = Math.min(balance, capacity);

		if (take < 0.005) continue;
		// Reparte en orden los períodos emitidos que cubre este descuento (para la glosa y la trazabilidad de la línea).
		const covered: CompensationPeriod[] = [];
		let months: number | null = 0;
		let left = take;

		while (left >= 0.005 && queue.length) {
			const head = queue[0];
			const part = Math.min(left, head.amount);

			covered.push({
				invoice_id: head.invoice_id,
				invoice_number: head.invoice_number,
				period_start: head.period_start,
				period_end: head.period_end,
				amount: round2(part),
			});
			months = months !== null && Math.abs(part - head.full) < 0.005 ? months + head.months : null;
			head.amount = round2(head.amount - part);
			left = round2(left - part);
			if (head.amount < 0.005) queue.shift();
		}
		const after = applyCompensation(base, round2(already + take), mode);

		p.addCompensation(
			invoice,
			line,
			take,
			covered,
			item.id,
			mode,
			months !== null && input.quantity_delta > 0 ? { quantity: input.quantity_delta, months } : null
		);
		p.ops.push({
			kind: 'insert_invoice_adjustment',
			invoice_id: invoice.id,
			type: 'downsell',
			amount_diff: -round2(p.toContract(take, item.currency, invoice.issue_date ?? p.effective)),
			notes: `Cobro en exceso de "${name}" en períodos ya emitidos (${range(covered).join(', ')}): ${currency} ${money(take)} compensados en esta factura, en la línea del mismo producto (${
				mode === 'quantity' ? `cantidad ${before.quantity} → ${after.quantity}` : `precio unitario ${before.unit_price} → ${after.unit_price}`
			})`,
		});
		compensated.push({
			invoice_id: invoice.id,
			invoice_number: invoice.invoice_number,
			issue_date: invoice.issue_date,
			period_start: line.billing_period_start,
			period_end: line.billing_period_end,
			line_before: capacity,
			amount: round2(capacity - after.subtotal),
			line_after: after.subtotal,
			quantity_before: before.quantity,
			quantity_after: after.quantity,
			unit_price_before: before.unit_price,
			unit_price_after: after.unit_price,
		});
		if (capacity - take < 0.005)
			p.warn(
				'compensation_line_zero',
				`La línea de "${name}" en la factura ${invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`} queda en 0 (lo ya facturado cubre el período completo): se conserva con el ajuste y no se envía al ERP`
			);
		balance = round2(balance - take);
	}
	const numbers = issued.map((row) => row.invoice_number ?? `del ${row.issue_date ?? row.period_start}`);

	if (balance >= 0.005)
		p.block(
			'compensation_exceeds_pending',
			`Lo cobrado de más por "${name}" (${currency} ${money(amount)}) no cabe en ${
				compensated.length ? 'las facturas por emitir del producto' : 'ninguna factura por emitir del producto'
			}: quedan ${currency} ${money(balance)} sin compensar`,
			COMPENSATION_BALANCE_STEP
		);
	else
		p.warn(
			'issued_overcharge_compensated',
			`"${name}" se cobró de más en ${numbers.length === 1 ? `la factura ${numbers[0]}` : `${numbers.length} facturas ya emitidas (${numbers.join(', ')})`}: ${currency} ${money(amount)}. Lo ya facturado de más se compensa en ${
				compensated.length === 1
					? `la factura por emitir del ${compensated[0].issue_date ?? compensated[0].period_start ?? ''}`
					: `las ${compensated.length} próximas facturas por emitir`
			} del mismo producto, que ${compensated.length === 1 ? 'sale' : 'salen'} con ${
				mode === 'quantity' ? 'menos cantidad' : 'menor precio unitario'
			} y sin descuento; las emitidas no se tocan`
		);

	return { item_id: item.id, product_name: item.product_name, currency, mode, amount, issued, compensated, pending_balance: Math.max(0, balance) };
}

// ------------------------------------------------------------------ planificadores por tipo

function planItemRemove(p: Planner, itemIds: string[], label: 'item_remove' | 'contract_cancel') {
	const removed = new Set<string>();
	let totalDelta = 0;
	let timing: 'early' | 'non_renewal' | 'mixed' | null = null;

	for (const [index, itemId] of itemIds.entries()) {
		const item = p.findItem(itemId, `change.items.${index}.item_id`);

		if (!item || !p.assertRemovable(item)) continue;
		const monthly = itemMonthly(item);
		const itemTiming: 'early' | 'non_renewal' = item.end_date && p.effective > item.end_date ? 'non_renewal' : 'early';

		timing = timing === null || timing === itemTiming ? itemTiming : 'mixed';
		removed.add(item.id);
		if (item.is_recurring === false || monthly === 0) {
			if (monthly === 0) p.warn('mrr_zero_items_skipped', `"${item.product_name}" tiene MRR 0: se marca la baja sin ajuste de MRR`);
			p.churnItem(item, itemTiming, 0);
			p.removeItemFromInvoices(item, p.effective, label === 'contract_cancel' ? 'cancelación' : 'baja');
			continue;
		}
		if (itemTiming === 'early') {
			p.assertOpenPeriod(p.effective);
			const term = monthsCeil(p.effective, item.end_date!);
			const quantity = num(item.quantity) || 1;
			const unit = round6(-monthly / quantity);

			p.insertItem({
				// Espejo de una baja: son las unidades del ítem que se quita (nunca un ajuste de precio).
				...adjustmentMark('quantity', 0, 0),
				key: p.newKey(),
				product_id: item.product_id,
				product_name: item.product_name ?? 'Producto',
				account: item.account,
				item_type: item.item_type,
				unit_of_measure: item.unit_of_measure,
				categoria: 'CHURN', // se ajusta a DOWNSELL abajo si quedan otros productos
				quantity,
				unit_price: unit,
				annual_unit_price: round6(unit * 12),
				price_entry_mode: 'monthly',
				discount_type: null,
				discount_value: 0,
				price: round2(-monthly * term),
				final_price: round2(-monthly * term),
				currency: item.currency ?? p.ctx.contract.contract_currency,
				billing_frequency: item.billing_frequency ?? 'Mensual',
				billing_method: item.billing_method ?? 'Anticipado',
				is_recurring: true,
				start_date: p.effective,
				end_date: item.end_date!,
				term_months: term,
				related_item_id: item.id,
				renews_item_id: null,
				// D-CTR-4 (spec-revenue-y-metricas §6, Domi 01-10): la baja/ajuste se registra hoy; `start_date` es la fecha efectiva. Así el CMRR anticipa la contracción desde el booking.
				booking_date: p.ctx.today,
				auto_renew: false,
				price_id: null,
				quote_item_id: null,
			});
		}
		p.churnItem(item, itemTiming, monthly);
		p.removeItemFromInvoices(item, p.effective, label === 'contract_cancel' ? 'cancelación' : 'baja');
		totalDelta -= p.toContract(monthly, item.currency, item.start_date ?? p.effective);
	}
	p.assertNoUnified(removed, p.effective);
	// Pactos programados de los ítems que se dan de baja: `cancelled` (`item_ended`).
	cancelPactsOfEndedItems(p, removed);
	// Un producto que se quita mientras siguen otros es DOWNSELL a nivel métricas (benchmark §6); el último, CHURN.
	const remaining = liveRecurring(p.itemsAfter).filter((item) => !removed.has(item.id) && !item.id.startsWith('new:'));
	const categoria = remaining.length ? 'DOWNSELL' : 'CHURN';

	for (const op of p.ops)
		if (op.kind === 'insert_item' && op.item.categoria === 'CHURN' && categoria === 'DOWNSELL') op.item.categoria = 'DOWNSELL';
	for (const row of p.itemsAfter)
		if (row.id.startsWith('new:') && row.categoria === 'CHURN' && categoria === 'DOWNSELL') row.categoria = 'DOWNSELL';
	for (const entry of p.added) if (entry.categoria === 'CHURN' && categoria === 'DOWNSELL') entry.categoria = 'DOWNSELL';
	p.mrrDelta = round2(totalDelta);

	return { categoria, timing, removed, totalDelta: round2(totalDelta) };
}

function assertReason(p: Planner) {
	if (p.req.reason_id && !p.ctx.churn_reason) p.error('reason_id', 'El motivo de catálogo no existe o está inactivo en el holding');
	if (!p.req.reason_id && !p.req.reason?.trim()) p.error('reason', 'Indica el motivo de la baja (catálogo o texto)');
}

export function planRemove(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'item_remove');
	const refs = (req.change.items ?? []) as Array<{ item_id?: string }>;

	p.assertState();
	assertReason(p);
	if (!refs.length) p.error('change.items', 'Indica al menos un ítem a quitar');
	const { categoria, timing, totalDelta } = planItemRemove(
		p,
		refs.map((ref) => String(ref.item_id ?? '')),
		'item_remove'
	);
	// Mismas sugerencias que contract_cancel, para los ítems que se quitan y sus ajustes vivos.
	const removed = ctx.items.filter((item) => refs.some((ref) => ref.item_id === item.id));

	p.extras.effective_date_suggestions = effectiveDateSuggestions(
		ctx,
		[...removed, ...removed.flatMap((item) => liveAdjustmentsOf(ctx, item, p.effective))],
		p.effective
	);

	p.closeHeaders(`Línea quitada por ${categoria === 'CHURN' ? 'churn' : 'downsell'} desde el ${p.effective}`);
	if (categoria === 'CHURN') {
		p.warn(
			'contract_without_live_items',
			'Con esta baja el contrato queda sin ítems recurrentes vigentes; el estado no cambia solo: para cancelarlo usa "Cancelar contrato"'
		);
	}
	const names = refs.map((ref) => ctx.items.find((item) => item.id === ref.item_id)?.product_name).filter(Boolean);

	return p.finish({
		type: categoria,
		subtype: timing,
		title: categoria === 'CHURN' ? 'Baja de ítems (churn parcial)' : 'Baja de producto (downsell)',
		description: `Se dio de baja ${names.join(', ')} desde el ${p.effective}: MRR ${ctx.contract.contract_currency} ${money(totalDelta)}`,
		amount_delta: totalDelta,
		metadata: { timing, churn_reason: ctx.churn_reason?.name ?? null },
	});
}

/** Ítems que cancela `contract_cancel`: recurrentes vivos (no espejos de baja, sin churn ni renovación). */
const cancelTargets = (items: ChangeItemRow[]) =>
	items.filter(
		(item) => item.is_recurring !== false && !REMOVAL_CATEGORIES.has(item.categoria ?? '') && !item.churn_date && !item.renewed_by_item_id
	);

/**
 * `contract_cancel` (§9.3.1): facturas con período desde la fecha efectiva que piden decisión. **Por Emitir** (no NC, no unificada) con
 * líneas de los ítems que se cancelan desde la fecha, o emitida en/desde la fecha → `emit` | `cancel` (default `cancel`); **emitida**
 * (no anulada) con líneas de esos ítems desde la fecha → `keep` | `void` (default `void`). `amount_after_effective` = lo que `cancel`/`void`
 * quita o acredita (neto, moneda de contrato; la PE facturada por OC se cancela entera).
 */
export function cancelDecisionsRequired(ctx: ChangeContext, effective: string): InvoiceDecisionRequired[] {
	const targets = new Set(cancelTargets(ctx.items).map((item) => item.id));
	const label = (invoice: ChangeInvoiceRow) => invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`;
	const afterRatio = (line: ChangeInvoiceLineRow) => {
		const start = line.billing_period_start ?? line.billing_period_end!;

		if (start >= effective) return 1;
		const total = diffDays(start, line.billing_period_end!) + 1;

		return total > 0 ? (diffDays(effective, line.billing_period_end!) + 1) / total : 1;
	};
	const result: InvoiceDecisionRequired[] = [];

	for (const invoice of ctx.invoices) {
		const targetLines = invoice.lines.filter(
			(line) => line.contract_item_id && targets.has(line.contract_item_id) && line.billing_period_end && line.billing_period_end >= effective
		);

		if (isEditablePending(invoice)) {
			const issuedAfter = (invoice.issue_date ?? '') >= effective && invoice.lines.length > 0;

			if (!targetLines.length && !issuedAfter) continue;
			const partial = isPartialBilled(invoice);
			const amount = partial
				? invoice.subtotal
				: round2(
						invoice.lines.reduce((sum, line) => {
							if (targetLines.includes(line))
								return sum + (isConsumptionLine(line) && afterRatio(line) < 1 ? 0 : line.subtotal * afterRatio(line));

							return issuedAfter ? sum + line.subtotal : sum;
						}, 0)
					);
			const manual = invoice.lines.some((line) => line.quantity_source === 'manual');

			result.push({
				invoice_id: invoice.id,
				invoice_number: invoice.invoice_number,
				issue_date: invoice.issue_date,
				status_group: 'pending',
				amount_after_effective: amount,
				options: ['emit', 'cancel'],
				default: 'cancel',
				reason_hint: `Por emitir ${label(invoice)}: ${money(amount)} corresponden a servicio desde el ${effective}${
					partial ? ' (facturada por OC: cancelarla la anula entera)' : ''
				}${manual ? ' (tiene líneas editadas a mano: entran a la misma decisión)' : ''}`,
			});
		} else if (isIssued(invoice) && targetLines.length) {
			const amount = round2(
				targetLines.reduce((sum, line) => {
					const remaining = line.subtotal > 0 ? Math.max(0, line.subtotal - num(line.previously_credited)) / line.subtotal : 1;

					return sum + line.subtotal * afterRatio(line) * remaining;
				}, 0)
			);

			if (amount <= 0) continue;
			result.push({
				invoice_id: invoice.id,
				invoice_number: invoice.invoice_number,
				issue_date: invoice.issue_date,
				status_group: 'issued',
				amount_after_effective: amount,
				options: ['keep', 'void'],
				default: 'void',
				reason_hint: `Emitida ${label(invoice)}: ${money(amount)} de servicio desde el ${effective}; anular emite una NC proporcional, conservar no`,
			});
		}
	}

	return result;
}

/** `contract_cancel` (§9.3.1): fechas para ajustar la cancelación (fin del último período emitido = sin NC; fin del período en curso). */
export function cancelDateSuggestions(ctx: ChangeContext, effective: string): EffectiveDateSuggestion[] {
	return effectiveDateSuggestions(ctx, cancelTargets(ctx.items), effective);
}

/**
 * Fechas efectivas sugeridas (mismo formato y motivos que `contract_cancel`) para los ítems dados: `last_issued_period` = el día después del
 * fin del último período emitido de esos ítems (sin nota de crédito) y `current_period` = el día después del fin del período en curso. La
 * usan `contract_cancel`, `item_remove` y `pause` para que el front ofrezca "Usar <fecha>" cuando la fecha cae dentro de un período emitido.
 */
export function effectiveDateSuggestions(
	ctx: ChangeContext,
	targets: ChangeItemRow[],
	effective: string,
	action: 'end' | 'pause' = 'end'
): EffectiveDateSuggestion[] {
	const ids = new Set(targets.map((item) => item.id));
	const anchor = anchorDayOf(ctx.contract, ctx.items);
	const frontier = ctx.invoices
		.filter(isIssued)
		.flatMap((invoice) => invoice.lines)
		.filter((line) => line.contract_item_id && ids.has(line.contract_item_id))
		.map((line) => line.billing_period_end ?? '')
		.sort()
		.reverse()[0];
	const current = targets
		.filter((item) => item.start_date)
		.flatMap((item) => itemPeriods(engineShape(item), anchorOfItem(item, anchor)))
		.filter((period) => period.period_start <= ctx.today && period.period_end >= ctx.today)
		.map((period) => period.period_end)
		.sort()
		.reverse()[0];
	const suggestions: EffectiveDateSuggestion[] = [];

	if (frontier)
		suggestions.push({
			effective_date: addDays(frontier, 1),
			reason: 'last_issued_period',
			message:
				action === 'pause'
					? `Pausar desde el ${addDays(frontier, 1)} (después del último período emitido, ${frontier}): no hace falta nota de crédito`
					: `Terminar el ${frontier} (fin del último período emitido): no hace falta nota de crédito`,
		});
	if (current && !suggestions.some((entry) => entry.effective_date === addDays(current, 1)))
		suggestions.push({
			effective_date: addDays(current, 1),
			reason: 'current_period',
			message:
				action === 'pause'
					? `Pausar desde el ${addDays(current, 1)} (después del período en curso, ${current})`
					: `Terminar el ${current} (fin del período en curso)`,
		});

	return suggestions.filter((entry) => entry.effective_date !== effective);
}

export function planCancel(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'contract_cancel');

	p.assertState();
	assertReason(p);
	// §9.3.1: cada factura con período desde la fecha efectiva pide decisión (reemplaza el bloqueo `manual_lines_pending`).
	const required = cancelDecisionsRequired(ctx, req.effective_date);
	const byId = new Map(required.map((entry) => [entry.invoice_id, entry]));
	const sent = new Map<string, InvoiceDecisionAction>();

	for (const [index, decision] of (req.change.invoice_decisions ?? []).entries()) {
		const entry = byId.get(decision.invoice_id);

		if (!entry) p.error(`change.invoice_decisions.${index}.invoice_id`, 'La factura no está entre las que piden decisión para esta fecha');
		else if (!entry.options.includes(decision.action))
			p.error(
				`change.invoice_decisions.${index}.action`,
				`Para una factura ${entry.status_group === 'pending' ? 'por emitir' : 'emitida'} la decisión es ${entry.options.join(' o ')}`
			);
		else sent.set(decision.invoice_id, decision.action);
	}
	const missing = required.filter((entry) => !sent.has(entry.invoice_id));

	if (missing.length)
		p.block(
			'invoice_decision_required',
			`Decide qué hacer con ${missing.length === 1 ? 'la factura' : 'las facturas'} ${missing
				.map((entry) => entry.invoice_number ?? `del ${entry.issue_date ?? entry.invoice_id}`)
				.join(', ')} (período desde el ${req.effective_date})`,
			'Elige emitir o cancelar cada Por Emitir y conservar o anular con NC cada emitida (change.invoice_decisions)'
		);
	for (const entry of required) p.invoiceDecisions.set(entry.invoice_id, sent.get(entry.invoice_id) ?? entry.default);
	p.forceManual = true;
	const targets = cancelTargets(ctx.items);
	const { totalDelta, timing } = planItemRemove(
		p,
		targets.map((item) => item.id),
		'contract_cancel'
	);

	// PE futuras del contrato sin líneas de ítems recurrentes (no recurrentes, líneas sin ítem) también se cancelan; la facturada por OC
	// con `cancel` se cancela entera (§9.3.1); con `emit` queda completa.
	for (const invoice of ctx.invoices.filter(isEditablePending)) {
		const decision = p.invoiceDecisions.get(invoice.id);

		if (decision === 'emit') continue;
		if (decision === 'cancel' && isPartialBilled(invoice)) {
			p.ops.push({ kind: 'cancel_invoice', invoice_id: invoice.id, note: `Cancelada por cancelación del contrato desde el ${p.effective}` });
			p.cancelledInvoices.push({ id: invoice.id, invoice_number: invoice.invoice_number, issue_date: invoice.issue_date });
			continue;
		}
		if (
			(invoice.issue_date ?? '') >= p.effective &&
			invoice.lines.length &&
			!p.skipPartial(invoice) &&
			!p.ops.some((op) => op.kind !== 'insert_item' && op.kind !== 'update_item' && 'invoice_id' in op && op.invoice_id === invoice.id)
		) {
			for (const line of [...invoice.lines]) p.deleteLine(invoice, line);
		}
	}
	p.closeHeaders(`Cancelada por cancelación del contrato desde el ${p.effective}`);
	const kept = required.filter((entry) => ['emit', 'keep'].includes(p.invoiceDecisions.get(entry.invoice_id) ?? ''));

	if (kept.length)
		p.warn(
			'billed_beyond_effective_date',
			`${kept.length === 1 ? 'La factura' : 'Las facturas'} ${kept
				.map((entry) => entry.invoice_number ?? `del ${entry.issue_date ?? entry.invoice_id}`)
				.join(', ')} ${kept.length === 1 ? 'queda' : 'quedan'} completa(s): lo de después del ${p.effective} queda facturado`
		);
	p.contractSet = {
		status: CONTRACT_CANCELLED,
		churn_date: p.effective,
		churn_reason_id: ctx.churn_reason?.id ?? null,
		churn_reason: ctx.churn_reason?.name ?? req.reason ?? null,
	};
	const decisions = required.map((entry) => ({ ...entry, action: p.invoiceDecisions.get(entry.invoice_id) ?? entry.default }));

	p.extras.invoice_decisions_required = decisions;
	p.extras.effective_date_suggestions = cancelDateSuggestions(ctx, req.effective_date);

	return p.finish({
		type: 'CHURN',
		subtype: 'contract_cancel',
		title: 'Cancelación de contrato (churn)',
		description:
			`Se canceló ${ctx.contract.contract_number ?? ''} desde el ${p.effective}: MRR ${ctx.contract.contract_currency} ${money(totalDelta)}`.replace(
				/\s+/g,
				' '
			),
		amount_delta: totalDelta,
		metadata: {
			timing,
			churn_reason: ctx.churn_reason?.name ?? null,
			invoice_decisions: decisions.map((entry) => ({
				invoice_id: entry.invoice_id,
				invoice_number: entry.invoice_number,
				status_group: entry.status_group,
				action: entry.action,
				defaulted: !sent.has(entry.invoice_id),
				amount_after_effective: entry.amount_after_effective,
			})),
		},
	});
}

// ------------------------------------------------------------------ pactos (contract_scheduled_changes, §9.3.6)

/** Orden de aplicación de los pactos de un mismo acto: volumen, precio fijo, porcentajes/índice y luego término y frecuencia. */
const PACT_ORDER: Array<ScheduledChangeRow['kind']> = ['quantity', 'new_unit_price', 'percent_uplift', 'index', 'term', 'billing_frequency'];

/** Redondeo del unitario resultante de un pacto (`rounding`, §3.1 de la spec de pactos). */
export const roundPactUnit = (unit: number, quantity: number, rounding: ScheduledChangeRow['rounding']): number => {
	if (rounding === 'unit_0') return Math.round(unit);
	if (rounding === 'monthly_0') return quantity > 0 ? round6(Math.round(unit * quantity) / quantity) : round6(unit);
	if (rounding === 'none') return round6(unit);

	return round2(unit);
};

/**
 * Variación (%) de un pacto `index` a una fecha: último valor publicado ≤ fecha − `index_lag_months` contra `index_base_value`, más `value`
 * puntos (Supuesto: `value` = spread sobre el índice, p. ej. IPC + 2; 0 = solo el índice). null si no hay dato (blocker `index_value_missing`).
 */
export function indexVariation(
	pact: Pick<ScheduledChangeRow, 'index_code' | 'index_base_value' | 'index_lag_months' | 'value'>,
	series: Map<string, Array<{ date: string; value: number }>> | undefined,
	date: string
): { percent: number; index_value: number; index_date: string } | null {
	const base = num(pact.index_base_value);
	const asOf = addMonths(date, -Math.max(0, num(pact.index_lag_months)));
	const point = [...(series?.get(pact.index_code ?? '') ?? [])].filter((row) => row.date <= asOf).sort((a, b) => b.date.localeCompare(a.date))[0];

	if (!point || base <= 0) return null;

	return { percent: round6((point.value / base - 1) * 100 + num(pact.value)), index_value: point.value, index_date: point.date };
}

/** Valores del ítem que un pacto mueve. */
interface PactTarget {
	quantity: number;
	unit: number;
	term: number;
	frequency: string;
}

/**
 * Aplica un pacto sobre los valores del ítem: devuelve el valor efectivamente usado (`applied_value`) o null si falta el índice (bloquea).
 * `quantity` → cantidad; `new_unit_price` → unitario (moneda del ítem); `percent_uplift` / `index` → unitario × (1 + %); `term` → meses;
 * `billing_frequency` → meses de la frecuencia (§3.2 de la spec de pactos).
 */
function applyPact(
	p: Planner,
	pact: ScheduledChangeRow,
	target: PactTarget,
	date: string,
	override: number | null,
	locks: { term: boolean; frequency: boolean }
): number | null {
	const value = override ?? num(pact.value);

	switch (pact.kind) {
		case 'quantity':
			target.quantity = value;

			return value;
		case 'new_unit_price':
			target.unit = roundPactUnit(value, target.quantity, pact.rounding);

			return value;
		case 'percent_uplift':
			target.unit = roundPactUnit(target.unit * (1 + value / 100), target.quantity, pact.rounding);

			return value;
		case 'index': {
			const variation = override !== null ? { percent: override } : indexVariation(pact, p.ctx.index_series, date);

			if (!variation) {
				p.block(
					'index_value_missing',
					`No hay valor publicado del índice ${pact.index_code ?? ''} para aplicar el reajuste al ${date}`.replace(/\s+/g, ' '),
					'Espera la publicación del índice o aplica el pacto con un valor (value) explícito'
				);

				return null;
			}
			target.unit = roundPactUnit(target.unit * (1 + variation.percent / 100), target.quantity, pact.rounding);

			return variation.percent;
		}
		case 'term':
			if (!locks.term) target.term = Math.max(1, Math.round(value));

			return value;
		case 'billing_frequency': {
			const frequency = frequencyOfMonths(value);

			if (!frequency) {
				p.error(
					`scheduled_changes.${pact.id}`,
					`El pacto de frecuencia vale ${value} meses: no corresponde a una frecuencia (1, 3, 6, 12 o 24)`
				);

				return null;
			}
			if (!locks.frequency) target.frequency = frequency;

			return value;
		}
	}
}

/** Pactos `scheduled` de un disparo que alcanzan a un ítem (los suyos y los de alcance contrato), en orden de aplicación. */
export const pactsFor = (ctx: ChangeContext, itemId: string, trigger: ScheduledChangeRow['trigger']) =>
	(ctx.scheduled_changes ?? [])
		.filter((row) => row.status === 'scheduled' && row.trigger === trigger && (row.contract_item_id === itemId || row.contract_item_id === null))
		.sort((a, b) => PACT_ORDER.indexOf(a.kind) - PACT_ORDER.indexOf(b.kind));

/** Pactos `scheduled` de los ítems que se dan de baja → `cancelled` con `status_reason = item_ended` (spec de pactos §3.3). */
function cancelPactsOfEndedItems(p: Planner, itemIds: Set<string>) {
	for (const pact of p.ctx.scheduled_changes ?? []) {
		if (pact.status !== 'scheduled' || !pact.contract_item_id || !itemIds.has(pact.contract_item_id)) continue;
		p.ops.push({ kind: 'update_scheduled_change', id: pact.id, set: { status: 'cancelled', status_reason: 'item_ended' } });
	}
}

// ------------------------------------------------------------------ renovación (§9.3.4)

/**
 * Tasas "de todo el contrato" (`isWholeContractRate`, una sola fila por propósito y par que cubre el rango de los ítems) que la renovación
 * extiende al nuevo fin (op `extend_fx_rates`, aviso `fx_rate_extended` por par y propósito). No se extienden las de un par para el que el
 * pedido trae tasa nueva. Las extendidas entran al generador del preview (`extraInvoiceRates` / `extraItemRates`).
 */
function extendWholeContractRates(p: Planner, newEnd: string, sentPairs: Set<string>) {
	const { ctx } = p;
	const rows = ctx.contract.fx_rates ?? [];
	const starts = ctx.items.map((item) => item.start_date).filter((date): date is string => Boolean(date));

	if (!rows.length || !starts.length) return;
	const coverage = {
		start: starts.sort()[0],
		end: ctx.items
			.filter((item) => item.start_date)
			.map((item) => item.end_date ?? addMonths(item.start_date!, 12))
			.sort()
			.reverse()[0],
	};
	const groups = new Map<string, ContractFxRateRow[]>();

	for (const row of rows) {
		const key = `${row.purpose}|${upperCode(row.from_currency)}|${upperCode(row.to_currency)}`;

		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	const extended: NonNullable<ChangePreview['fx_rates_extended']> = [];

	for (const [key, group] of groups) {
		if (group.length !== 1 || sentPairs.has(key)) continue;
		const [row] = group;
		const periodEnd = String(row.period_end).slice(0, 10);

		if (!isWholeContractRate({ period_start: String(row.period_start), period_end: periodEnd }, coverage) || periodEnd >= newEnd) continue;
		extended.push({
			id: row.id,
			purpose: row.purpose,
			from_currency: upperCode(row.from_currency),
			to_currency: upperCode(row.to_currency),
			period_end_before: periodEnd,
			period_end_after: newEnd,
		});
		const copy: FxPeriodRate = { ...row, period_end: newEnd, created_at: '9999' };

		if (row.purpose === 'invoice') p.extraInvoiceRates.push(copy);
		if (row.purpose === 'item') p.extraItemRates.push(copy);
		p.warn(
			'fx_rate_extended',
			`La tasa ${row.purpose === 'item' ? 'pactada (métricas)' : row.purpose === 'invoice' ? 'de facturación' : 'de la compañía'} ${upperCode(
				row.from_currency
			)} → ${upperCode(row.to_currency)} (${num(row.rate)}) cubría todo el contrato: se extiende hasta el ${newEnd}`
		);
	}
	if (extended.length) {
		p.ops.push({ kind: 'extend_fx_rates', rates: extended.map((entry) => ({ id: entry.id, period_end: entry.period_end_after })) });
		p.extras.fx_rates_extended = extended;
	}
}

/** Pares (`propósito|from|to`) con tasa nueva en el pedido (`fx_invoice_rates` / `fx_item_rates`): no se extienden. */
const sentRatePairs = (p: Planner, contractCurrency: string, invoiceCurrency: string, currencies: string[]) => {
	const pairs = new Set<string>();
	const foreign = [...new Set(currencies)].filter((code) => code !== invoiceCurrency);

	for (const rate of p.req.change.fx_invoice_rates ?? [])
		pairs.add(`invoice|${upperCode(rate.from_currency) || (foreign.length === 1 ? foreign[0] : contractCurrency)}|${invoiceCurrency}`);
	for (const rate of p.req.change.fx_item_rates ?? []) pairs.add(`item|${upperCode(rate.from_currency)}|${contractCurrency}`);

	return pairs;
};

/** Ajustes vivos (UPSELL / DOWNSELL) que cuelgan de un ítem: los que su renovación toma en cuenta. */
const renewalAdjustmentsOf = (items: ChangeItemRow[], item: ChangeItemRow) =>
	items.filter(
		(row) =>
			row.related_item_id === item.id &&
			DELTA_CATEGORIES.has(row.categoria ?? '') &&
			!row.churn_date &&
			!row.renewed_by_item_id &&
			row.is_recurring !== false
	);

/** La renovación de `item` ya trae el valor de este ajuste: termina junto con él, después o no tiene fin (D3/MF-h). */
const isAbsorbedBy = (adjustment: ChangeItemRow, item: ChangeItemRow) =>
	Boolean(item.end_date) && (!adjustment.end_date || adjustment.end_date >= item.end_date!);

/**
 * Ítems del pedido que son ajustes ya incluidos en la renovación de su producto, que viene en el mismo pedido. No se renuevan aparte: el
 * RENEWAL del producto nace al precio con el aumento y otro RENEWAL por el ajuste lo cobraría dos veces (soporte 16-12, Ofiplan S07229).
 * No depende del orden del pedido. Un ajuste sin su producto en el pedido, o que termina antes que él, se renueva como siempre.
 */
export function adjustmentsInsideRenewal(items: ChangeItemRow[], requestedIds: string[]): Set<string> {
	const requested = new Set(requestedIds);
	const byId = new Map(items.map((item) => [item.id, item]));
	const inside = (id: string, path: string[]): boolean => {
		const row = byId.get(id);
		const parent = row?.related_item_id ? byId.get(row.related_item_id) : undefined;

		if (!row || !parent || !requested.has(parent.id) || path.includes(parent.id)) return false;
		if (!isAbsorbedBy(row, parent) || !renewalAdjustmentsOf(items, parent).includes(row)) return false;

		// Si el producto tampoco se renueva por sí mismo (es ajuste de otro), no absorbe a nadie.
		return !inside(parent.id, [...path, parent.id]);
	};

	return new Set(requestedIds.filter((id) => inside(id, [id])));
}

/**
 * Producto ya renovado del que cuelga este ajuste, cuando el ajuste termina el mismo día que él. Su renovación ya lo trae: un cambio de
 * precio o cantidad que llega con el producto renovado se aplica también en la renovación (`planItemChange`, aviso `renewed_item_change`),
 * pero el ajuste del período que termina queda sin marca de renovado. Renovarlo aparte cobraría el aumento dos veces desde que parte la
 * renovación (soporte 18-12, SimpliRoute S07024: la factura del 25-01-2027 pasaba de 17.561,84 a 19.852,52). Un ajuste que termina
 * después que su producto no entra: ese tramo no lo cubre la renovación y se sigue renovando como siempre.
 */
export function renewedProductOf(items: ChangeItemRow[], adjustment: ChangeItemRow): ChangeItemRow | null {
	if (!DELTA_CATEGORIES.has(adjustment.categoria ?? '') || !adjustment.related_item_id) return null;
	const parent = items.find((row) => row.id === adjustment.related_item_id);

	return parent?.renewed_by_item_id && parent.end_date && adjustment.end_date === parent.end_date ? parent : null;
}

export function planRenewal(ctx: ChangeContext, req: ContractChangeRequestDto, options: PlanOptions = {}): ChangePlan {
	const p = new Planner(ctx, req, 'renewal', options);
	const refs = (req.change.items ?? []) as Array<Record<string, unknown>>;
	const engineItems: NewItemRow[] = [];
	const renewed: Array<{ item_id: string; key: string; absorbed: string[]; adjustment: string | null }> = [];
	const decisions = new Map((req.change.scheduled_change_decisions ?? []).map((decision) => [decision.scheduled_change_id, decision]));
	const appliedPacts: NonNullable<ChangePreview['scheduled_changes']>['applied'] = [];
	const skippedPacts: NonNullable<ChangePreview['scheduled_changes']>['skipped'] = [];
	const createdPacts: NonNullable<ChangePreview['scheduled_changes']>['created'] = [];
	const pactOps = new Set<string>();
	const contractCurrency = upperCode(ctx.contract.contract_currency);
	const invoiceCurrency = upperCode(ctx.contract.invoice_currency) || contractCurrency;
	let mrrDelta = 0;
	let groupCounter = 0;

	p.assertState();
	// Confirmar una propuesta del job `contracts-auto-renewal` (§9.3.5): debe ser del contrato y seguir abierta.
	if (req.origin?.type === 'renewal_proposal') {
		const proposal = ctx.renewal_proposal;

		if (!proposal) p.error('origin.event_id', 'La propuesta de renovación no existe en este contrato');
		else if (proposal.status !== 'open')
			p.block(
				'renewal_proposal_not_open',
				`La propuesta de renovación ya está ${proposal.status === 'confirmed' ? 'confirmada' : 'omitida'}: no se vuelve a confirmar`,
				'Revisa el historial del contrato'
			);
	}
	if (!refs.length) p.error('change.items', 'Indica al menos un ítem a renovar');
	if (req.change.catch_up === 'current_month') {
		p.error('change.catch_up', 'El catch-up en el mes actual todavía no está construido en el devengo: usa backdate (corregir hacia atrás)');
	}
	for (const [index, decision] of (req.change.scheduled_change_decisions ?? []).entries()) {
		const pact = (ctx.scheduled_changes ?? []).find((row) => row.id === decision.scheduled_change_id);

		if (!pact || pact.trigger !== 'on_renewal' || pact.status !== 'scheduled')
			p.error(
				`change.scheduled_change_decisions.${index}.scheduled_change_id`,
				'El pacto no existe, no es de renovación o ya no está programado'
			);
		if (decision.action === 'skip' && !decision.reason?.trim())
			p.error(`change.scheduled_change_decisions.${index}.reason`, 'Escribe el motivo para omitir el pacto');
	}
	const insideRenewal = adjustmentsInsideRenewal(
		ctx.items,
		refs.map((ref) => String(ref.item_id ?? ''))
	);

	for (const [index, ref] of refs.entries()) {
		const field = `change.items.${index}`;
		const item = p.findItem(String(ref.item_id ?? ''), `${field}.item_id`);

		if (!item) continue;
		if (insideRenewal.has(item.id)) {
			p.warn(
				'adjustment_inside_renewal',
				`El ajuste de "${item.product_name}" ya está incluido en la renovación del producto: no se renueva aparte`
			);
			continue;
		}
		const renewedProduct = renewedProductOf(ctx.items, item);

		if (renewedProduct) {
			const successor = ctx.items.find((row) => row.id === renewedProduct.renewed_by_item_id);

			p.block(
				'adjustment_product_already_renewed',
				`"${item.product_name}" ya se renovó${successor?.start_date ? ` desde el ${successor.start_date}` : ''}: su ajuste termina con él y no se renueva aparte`,
				'Si el ajuste debe seguir, cámbialo en la renovación del producto'
			);
			continue;
		}
		if (item.is_recurring === false) {
			p.error(`${field}.item_id`, `"${item.product_name}" no es recurrente: no se renueva`);
			continue;
		}
		if (!item.end_date) {
			p.error(`${field}.item_id`, `"${item.product_name}" no tiene fecha de fin: no hay qué renovar`);
			continue;
		}
		if (!p.assertRemovable(item)) continue;
		const start = addDays(item.end_date, 1);
		const termLocked = ref.term_months !== undefined && ref.term_months !== null;
		let term = Number(ref.term_months ?? item.term_months) || 1;
		let endLocked = false;

		if (typeof ref.end_date === 'string') {
			const whole = wholeMonths(start, ref.end_date);

			if (!whole) {
				p.error(
					`${field}.end_date`,
					`El fin ${ref.end_date} no es un número entero de meses desde el ${start} (por ejemplo, ${itemEndDate(start, monthsCeil(start, ref.end_date))})`
				);
				continue;
			}
			term = whole;
			endLocked = true;
		}
		p.assertOpenPeriod(start, `El inicio de la renovación de "${item.product_name}"`);
		if (start < p.effective)
			p.warn(
				'retroactive_renewal',
				`"${item.product_name}" venció el ${item.end_date}: la renovación parte el ${start} y el devengo se corrige hacia atrás`
			);
		// Los ajustes vivos del ítem madre que llegan a su fin se absorben: la renovación parte del valor vigente (S3-15 "valor anterior").
		// D3/MF-h: un ajuste que termina DESPUÉS del madre también se absorbe y se corta al fin del madre (sin doble cobro desde la
		// renovación); uno que termina ANTES no se absorbe y se avisa (`adjustment_not_absorbed`) con su fin, en vez de ignorarlo en silencio.
		const adjustments = renewalAdjustmentsOf(ctx.items, item);
		const children = adjustments.filter((row) => isAbsorbedBy(row, item));
		const notAbsorbed = adjustments.filter((row) => !isAbsorbedBy(row, item));

		if (notAbsorbed.length)
			p.warn(
				'adjustment_not_absorbed',
				`La renovación de "${item.product_name}" no absorbe ${notAbsorbed.length} ajuste(s) que terminan antes que el ítem (${item.end_date}): ${notAbsorbed
					.map(
						(row) =>
							`${row.categoria} ${num(row.quantity)} × ${money(num(row.unit_price ?? num(row.annual_unit_price) / 12))} hasta el ${row.end_date}`
					)
					.join('; ')}. La renovación parte sin ellos`
			);
		for (const child of children) {
			if (child.end_date === item.end_date) continue;
			// Ajuste que sobrevive al madre (o sin fin): se corta al fin del madre; lo que facturaba desde la renovación lo cubre el RENEWAL.
			const after = p.itemsAfter.find((row) => row.id === child.id)!;

			p.ops.push({ kind: 'update_item', item_id: child.id, set: { end_date: item.end_date } });
			after.end_date = item.end_date;
			p.touchRsm(start);
			p.removeItemFromInvoices(after, start, 'renovación');
		}
		// Valor vigente del producto = el ítem y **todos** los ajustes que la renovación absorbe, por su vínculo. `buildItemGroups` agrupa
		// por nombre y cuenta: un ajuste con otra cuenta u otro nombre que su ítem (cuenta corregida a mano, dato heredado) caía en otro
		// grupo y la renovación lo absorbía sin sumar su valor (SimpliRoute CTR-2026-61, 30-11: 30 × 155.800 al mes). Se valorizan juntos.
		const foreign = children.filter(
			(child) => (child.product_name || '—') !== (item.product_name || '—') || (child.account || '').trim() !== (item.account || '').trim()
		);
		const group = buildItemGroups(
			[item, ...children.map((child) => ({ ...child, product_name: item.product_name, account: item.account }))],
			item.end_date
		)[0];

		if (foreign.length)
			p.warn(
				'adjustment_other_account',
				`La renovación de "${item.product_name}"${item.account?.trim() ? ` (cuenta ${item.account.trim()})` : ''} incluye ${foreign.length} ajuste(s) registrado(s) con otra cuenta o nombre: ${foreign
					.map(
						(child) =>
							`${child.product_name ?? 'Producto'}${child.account?.trim() ? ` · ${child.account.trim()}` : ''} (${child.categoria} ${num(child.quantity)} × ${money(num(child.unit_price ?? num(child.annual_unit_price) / 12))})`
					)
					.join('; ')}. Su valor queda dentro de este producto; si corresponde a otro, corrígelo antes de renovar`
			);
		const quantity = group?.quantity ?? num(item.quantity);
		const mrr = group?.mrr ?? itemMonthly(item);
		// Valor vigente con que nace el RENEWAL: el precio del producto como dato (29-11). Con ajustes absorbidos, el que dejó el último
		// que tocó el precio; MRR ÷ cantidad solo si ese dato no reproduce el MRR (ajustes anteriores a la marca).
		const vigente = children.length
			? currentListPrice([item, ...children], item, { quantity, mrr, item_ids: [item.id, ...children.map((child) => child.id)] }, item.end_date)
			: null;
		const pct = vigente ? vigente.pct : item.discount_type === 'Porcentaje' ? num(item.discount_value) : 0;
		const unit = vigente ? round6(vigente.unit) : num(item.unit_price ?? num(item.annual_unit_price) / 12);
		const key = p.newKey();
		const annual = item.price_entry_mode === 'annual';

		if (children.length)
			p.warn(
				'adjustments_absorbed',
				`La renovación de "${item.product_name}" absorbe ${children.length} ajuste(s) vigente(s): parte de ${quantity} × ${money(unit)}`
			);
		// Pactos `on_renewal` del ítem (y los de alcance contrato): se aplican en el mismo acto salvo que la usuaria los omita con motivo.
		const target: PactTarget = {
			quantity,
			unit,
			term,
			frequency: String(ref.billing_frequency ?? item.billing_frequency ?? 'Mensual'),
		};

		for (const pact of pactsFor(ctx, item.id, 'on_renewal')) {
			const decision = decisions.get(pact.id);

			if (decision?.action === 'skip') {
				if (!pactOps.has(pact.id)) {
					p.ops.push({ kind: 'update_scheduled_change', id: pact.id, set: { status: 'skipped', status_reason: decision.reason ?? null } });
					skippedPacts.push({ id: pact.id, kind: pact.kind, item_id: pact.contract_item_id, reason: decision.reason ?? '' });
					pactOps.add(pact.id);
				}
				continue;
			}
			const override = decision?.value ?? (options.scheduled_change?.id === pact.id ? options.scheduled_change.value : null) ?? null;
			const used = applyPact(p, pact, target, start, override, {
				term: termLocked || endLocked,
				frequency: ref.billing_frequency !== undefined,
			});

			if (used === null) continue;
			if (!pactOps.has(pact.id)) {
				p.ops.push({ kind: 'update_scheduled_change', id: pact.id, set: { status: 'applied', applied_value: used } });
				appliedPacts.push({
					id: pact.id,
					kind: pact.kind,
					item_id: pact.contract_item_id,
					value: num(pact.value),
					applied_value: used,
					trigger: pact.trigger,
				});
				pactOps.add(pact.id);
			}
		}
		term = target.term;
		// Valores pedidos explícitamente (precio libre): pisan a los pactos y quedan como pacto `on_renewal` `applied` (trazable).
		const groupKey = `group:${++groupCounter}`;
		const explicit: Array<{ kind: 'quantity' | 'new_unit_price'; value: number }> = [];

		if (ref.quantity !== undefined && ref.quantity !== null && Math.abs(num(ref.quantity) - target.quantity) > 1e-9) {
			target.quantity = num(ref.quantity);
			explicit.push({ kind: 'quantity', value: target.quantity });
		}
		if (ref.unit_price !== undefined && ref.unit_price !== null) {
			const requested = ref.price_entry_mode === 'annual' ? round6(num(ref.unit_price) / 12) : num(ref.unit_price);

			if (Math.abs(requested - target.unit) > 1e-6) {
				target.unit = requested;
				explicit.push({ kind: 'new_unit_price', value: requested });
			}
		}
		const pctNew = ref.discount_value !== undefined && ref.discount_value !== null ? num(ref.discount_value) : pct;
		const end = itemEndDate(start, term);
		const price = round2(unit * quantity * term);
		const renewalRow: NewItemRow = {
			key,
			product_id: item.product_id,
			product_name: item.product_name ?? 'Producto',
			account: item.account,
			item_type: item.item_type,
			unit_of_measure: item.unit_of_measure,
			categoria: 'RENEWAL',
			quantity,
			unit_price: annual ? null : unit,
			annual_unit_price: round6(unit * 12),
			price_entry_mode: annual ? 'annual' : 'monthly',
			discount_type: pct > 0 ? 'Porcentaje' : null,
			discount_value: pct,
			price,
			final_price: round2(price * (1 - pct / 100)),
			currency: item.currency ?? ctx.contract.contract_currency,
			billing_frequency: target.frequency,
			billing_method: String(ref.billing_method ?? item.billing_method ?? 'Anticipado'),
			is_recurring: true,
			start_date: start,
			end_date: end,
			term_months: term,
			related_item_id: null,
			renews_item_id: item.id,
			booking_date: p.effective,
			auto_renew: item.auto_renew,
			price_id: item.price_id,
			quote_item_id: null,
			billing_anchor_day: validAnchorDay(item.billing_anchor_day),
		};

		p.insertItem(renewalRow);
		// S3-15 (§9.3.4): precio o cantidad nuevos = RENEWAL al valor vigente + ítem de ajuste (fórmula unificada de item_change).
		const delta = unifiedDelta({
			current_quantity: quantity,
			current_mrr: round2(unit * quantity * (1 - pct / 100)),
			new_quantity: target.quantity,
			new_unit_price: target.unit,
			discount_pct: pctNew,
		});
		let adjustmentKey: string | null = null;

		if (delta && delta.monthly_new <= 0) {
			p.error(`${field}.quantity`, 'El mensual renovado debe ser mayor que 0; para no renovar usa item_remove');
			continue;
		}
		if (delta) {
			adjustmentKey = p.newKey();
			p.insertItem({
				...renewalRow,
				// El RENEWAL nace al valor vigente (`unit`, `pct`): contra ese neto se decide si el ajuste es de cantidad, de precio o de ambos.
				...adjustmentMark(
					adjustmentKindOf(delta.quantity_delta, unit * (1 - pct / 100), target.unit * (1 - pctNew / 100)),
					target.unit,
					pctNew
				),
				key: adjustmentKey,
				categoria: delta.categoria,
				quantity: delta.quantity,
				unit_price: delta.unit_price,
				annual_unit_price: round6(delta.unit_price * 12),
				price_entry_mode: 'monthly',
				discount_type: null,
				discount_value: 0,
				price: round2(delta.mrr_delta * term),
				final_price: round2(delta.mrr_delta * term),
				related_item_id: key,
				renews_item_id: null,
				auto_renew: false,
				price_id: null,
			});
			mrrDelta += p.toContract(delta.mrr_delta, item.currency, start);
		}
		for (const entry of explicit) {
			p.ops.push({
				kind: 'insert_scheduled_change',
				row: {
					contract_item_ref: item.id,
					group_key: explicit.length > 1 ? groupKey : null,
					parent_id: null,
					trigger: 'on_renewal',
					effective_date: start,
					kind: entry.kind,
					value: entry.value,
					status: 'applied',
					status_reason: null,
					applied_value: entry.value,
					origin: { type: 'renewal', ...(req.origin ?? { type: 'manual' }) },
					notes: req.reason ?? null,
				},
			});
			createdPacts.push({ kind: entry.kind, item_id: item.id, value: entry.value, trigger: 'on_renewal', status: 'applied' });
		}
		// Facturas: una línea neta por período al valor renovado (como la línea neta de S3-14), ligada al RENEWAL.
		const monthlyNet = delta ? delta.monthly_new : round2(unit * quantity * (1 - pct / 100));

		engineItems.push({
			...renewalRow,
			quantity: delta ? target.quantity : quantity,
			unit_price: delta ? target.unit : unit,
			discount_type: (delta ? pctNew : pct) > 0 ? 'Porcentaje' : null,
			discount_value: delta ? pctNew : pct,
			final_price: round2(monthlyNet * term),
		});
		renewed.push({ item_id: item.id, key, absorbed: children.map((child) => child.id), adjustment: adjustmentKey });
	}
	for (const entry of renewed) {
		for (const itemId of [entry.item_id, ...entry.absorbed]) {
			p.ops.push({ kind: 'update_item', item_id: itemId, set: { renewed_by_key: entry.key } });
			const after = p.itemsAfter.find((row) => row.id === itemId)!;

			after.renewed_by_item_id = entry.key;
			p.adjusted.push({ ...previewOf(after), renews_item_id: null });
		}
	}
	// FX (§9.3.4): tasas nuevas del pedido (multimoneda por par) y extensión de las de todo el contrato al nuevo fin.
	const currencies = renewed.map((entry) => upperCode(ctx.items.find((item) => item.id === entry.item_id)?.currency) || contractCurrency);

	addChangeRates(p, contractCurrency, invoiceCurrency, currencies);
	const newEnd = engineItems
		.map((item) => item.end_date)
		.sort()
		.reverse()[0];

	if (newEnd) extendWholeContractRates(p, newEnd, sentRatePairs(p, contractCurrency, invoiceCurrency, currencies));
	p.addGeneratedInvoices(engineItems, 'cycle');
	p.closeHeaders('Renovación');
	p.mrrDelta = round2(mrrDelta);
	if (appliedPacts.length || skippedPacts.length || createdPacts.length)
		p.extras.scheduled_changes = { applied: appliedPacts, skipped: skippedPacts, created: createdPacts };
	const names = engineItems.map((item) => item.product_name);
	const withPrice = renewed.some((entry) => entry.adjustment);

	return p.finish({
		type: 'RENEWAL',
		subtype: withPrice ? 'price_change' : null,
		title: `Renovación de ${engineItems.length} ítem(s)`,
		description: `Se renovó ${names.join(', ')} ${withPrice ? `con valor nuevo (MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)})` : 'al mismo precio'}${
			engineItems[0] ? ` desde el ${engineItems.map((item) => item.start_date).sort()[0]}` : ''
		}`,
		amount_delta: round2(mrrDelta),
		items_affected: renewed.flatMap((entry) => [entry.item_id, ...entry.absorbed]),
		metadata: {
			renewals: renewed.map((entry) => ({
				item_id: entry.item_id,
				renewed_by: entry.key,
				absorbed: entry.absorbed,
				adjustment: entry.adjustment,
			})),
			catch_up: req.change.catch_up ?? 'backdate',
			scheduled_changes: {
				applied: appliedPacts.map((pact) => pact.id),
				skipped: skippedPacts.map((pact) => pact.id),
				created: createdPacts.length,
			},
			fx_rates_extended: p.extras.fx_rates_extended ?? [],
		},
	});
}

function assertQuoteOrigin(p: Planner) {
	const origin = p.req.origin;

	if (!origin || origin.type !== 'quote') return;
	const quote = p.ctx.quote;

	if (!quote) {
		p.error('origin.quote_id', 'La cotización no existe en el holding');

		return;
	}
	if (quote.already_applied) {
		// Por línea (Brightcell 10-11): una cotización puede aplicarse en dos pedidos (p. ej. una línea como ajuste del ítem que ya existe y
		// otra como ítem nuevo con otra cuenta). Bloquea solo si el pedido no trae líneas de la cotización o todas ya se aplicaron.
		const requested = ((p.req.change.items ?? []) as Array<{ quote_item_id?: string | null }>)
			.map((ref) => ref.quote_item_id)
			.filter((id): id is string => typeof id === 'string' && id.length > 0);
		const applied = new Set(quote.applied_quote_item_ids ?? []);
		const alreadyApplied = requested.filter((id) => applied.has(id));

		if (!requested.length || alreadyApplied.length === requested.length)
			p.block('quote_already_applied', 'Esta cotización ya se aplicó a un contrato', 'Revisa el historial del contrato o usa origen manual');
		else if (alreadyApplied.length)
			p.block(
				'quote_item_already_applied',
				`${alreadyApplied.length === 1 ? 'Una línea' : `${alreadyApplied.length} líneas`} de la cotización ya se aplicaron a un contrato`,
				'Quita esas líneas del pedido: las que faltan sí se pueden aplicar'
			);
		else p.warn('quote_partially_applied', 'La cotización ya se aplicó en parte: estas líneas son lo que faltaba');
	}
	if (/nuevo\s*cliente|new\s*business|new\s*client/i.test(quote.quote_type ?? '')) {
		p.block(
			'new_business_quote_on_existing_contract',
			'Esta cotización es de nuevo negocio (cliente nuevo) y no se suma a un contrato existente',
			'Si es un producto nuevo para este cliente, cámbiala a Cross-sell; si amplía uno que ya tiene, a Upsell'
		);
	}
}

/**
 * Aviso `possible_duplicate`: ya hay un ítem del mismo producto y cuenta que parte el mismo día (sin contar espejos de baja ni el propio
 * ítem). Lo usan `item_add` y `item_update` (cambio de cuenta).
 */
function warnPossibleDuplicate(
	p: Planner,
	items: ChangeItemRow[],
	target: { id?: string; product_id: string | null; product_name: string | null; account: string | null; start_date: string | null }
) {
	const account = target.account ?? '';
	const duplicate = items.find(
		(item) =>
			item.id !== target.id &&
			item.product_id === target.product_id &&
			(item.account ?? '').trim() === account &&
			item.start_date === target.start_date &&
			!REMOVAL_CATEGORIES.has(item.categoria ?? '')
	);

	if (duplicate)
		p.warn(
			'possible_duplicate',
			`Ya hay un ítem "${target.product_name}"${account ? ` cuenta ${account}` : ''} que parte el ${target.start_date}: revisa que no sea un duplicado`
		);
}

/** `item_add` desde cotización: completa el ítem del pedido con los valores del ítem cotizado (lo pedido explícitamente manda). */
export function withQuoteDefaults(ref: Record<string, unknown>, quote: QuoteItemRow, effective: string): Record<string, unknown> {
	const has = (key: string) => ref[key] !== undefined && ref[key] !== null;
	const annual = quote.price_entry_mode === 'annual';
	const usesQuotePrice = !has('unit_price') && !has('price') && !has('price_id');

	return {
		...ref,
		product_id: has('product_id') ? ref.product_id : quote.product_id,
		quantity: has('quantity') ? ref.quantity : quote.quantity,
		...(usesQuotePrice && !quote.price_spec
			? { unit_price: annual ? quote.annual_unit_price : quote.unit_price, price_entry_mode: annual ? 'annual' : 'monthly' }
			: {}),
		discount_value: has('discount_value') ? ref.discount_value : quote.discount_value,
		billing_frequency: has('billing_frequency') ? ref.billing_frequency : (quote.billing_frequency ?? undefined),
		billing_method: has('billing_method') ? ref.billing_method : (quote.billing_method ?? undefined),
		// S3-4: fecha efectiva por defecto = inicio del ítem cotizado (si no es anterior a la fecha efectiva).
		start_date: has('start_date') ? ref.start_date : quote.start_date && quote.start_date >= effective ? quote.start_date : undefined,
		account: has('account') ? ref.account : (quote.account ?? undefined),
		item_type: has('item_type') ? ref.item_type : (quote.item_type ?? undefined),
		unit_of_measure: has('unit_of_measure') ? ref.unit_of_measure : (quote.unit_of_measure ?? undefined),
		is_recurring: has('is_recurring') ? ref.is_recurring : quote.is_recurring,
		currency: has('currency') ? ref.currency : (quote.currency ?? undefined),
	};
}

export function planItemAdd(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'item_add');
	const refs = (req.change.items ?? []) as Array<Record<string, unknown>>;
	const newItems: NewItemRow[] = [];
	const categories = new Set<string>();
	let mrrDelta = 0;

	p.assertState();
	assertQuoteOrigin(p);
	if (!refs.length) p.error('change.items', 'Indica al menos un ítem a agregar');
	const contractCurrency = upperCode(ctx.contract.contract_currency);
	const invoiceCurrency = upperCode(ctx.contract.invoice_currency) || contractCurrency;
	const multicurrencyBefore = ctx.contract.requires_multicurrency_billing === true;
	const enableMulticurrency = req.change.enable_multicurrency === true && !multicurrencyBefore;

	// Multimoneda (spec §6): `enable_multicurrency` enciende el flag en la misma transacción (antes de insertar los ítems).
	if (enableMulticurrency) {
		p.multicurrencyAfter = true;
		p.ops.push({ kind: 'set_multicurrency', enabled: true });
	}
	addChangeRates(p, contractCurrency, invoiceCurrency);
	const anchor = anchorDayOf(ctx.contract, ctx.items);
	const firstLive = liveRecurring(ctx.items).sort((a, b) => (a.start_date ?? '').localeCompare(b.start_date ?? ''))[0] ?? ctx.items[0];

	for (const [index, rawRef] of refs.entries()) {
		const field = `change.items.${index}`;
		// Desde cotización (`quote_item_id`): lo que el pedido no trae sale del ítem cotizado (producto, cantidad, precio o modelo, descuento,
		// frecuencia, método, inicio, cuenta); el ítem nuevo queda con `quote_item_id`.
		const quoteItem = quoteItemOf(p, rawRef, field);
		const ref = quoteItem ? withQuoteDefaults(rawRef, quoteItem, p.effective) : rawRef;
		const productId = String(ref.product_id ?? '');
		const productName =
			ctx.products.get(productId) ?? (quoteItem && quoteItem.product_id === productId ? (quoteItem.product_name ?? undefined) : undefined);

		if (!productName) {
			p.error(`${field}.product_id`, 'El producto no existe en el catálogo del holding');
			continue;
		}
		const isRecurring = ref.is_recurring !== false;
		const start = typeof ref.start_date === 'string' ? ref.start_date : p.effective;
		// §9.3.9: ciclo propio = día de su inicio (sin tramo prorrateado); si no, el del contrato.
		const ownAnchor = ref.billing_cycle === 'own' && isRecurring ? Number(start.slice(8, 10)) : null;
		// Multimoneda: la moneda del ítem es la pedida; desde cotización, la de la cotización (cierra U10); si no, la del contrato.
		const quoteCurrency = req.origin?.type === 'quote' ? upperCode(ctx.quote?.currency) : '';
		const currency = upperCode(ref.currency) || quoteCurrency || contractCurrency;

		if (currency !== contractCurrency && !p.multicurrency) {
			p.block(
				MULTICURRENCY_CODES.multicurrency_not_enabled,
				`"${productName}" está en ${currency} y el contrato en ${contractCurrency}: el contrato no factura ítems en distintas monedas`,
				MULTICURRENCY_NOT_ENABLED_STEP
			);
		}

		if (start < p.effective) {
			p.error(`${field}.start_date`, `El ítem no puede partir antes de la fecha efectiva (${p.effective})`);
			continue;
		}
		const account = typeof ref.account === 'string' && ref.account.trim() ? ref.account.trim() : null;
		const sameProduct = ctx.items.filter((item) => item.product_id === productId);
		const related =
			[...sameProduct]
				.filter(
					(item) =>
						// Ajuste = ampliación o reducción que cuelga de otro ítem. Una Expansión sin ítem base (el cliente ya tenía el producto en
						// otro contrato, CTR-2026-425Bolivia 13-11) es el ítem base de este contrato.
						!(DELTA_CATEGORIES.has(item.categoria ?? '') && item.related_item_id) &&
						!REMOVAL_CATEGORIES.has(item.categoria ?? '') &&
						!item.churn_date &&
						(!account || (item.account ?? '').trim() === account)
				)
				.sort((a, b) => (b.start_date ?? '').localeCompare(a.start_date ?? ''))[0] ?? null;
		// Co-terminación (D-B): el fin del contrato que rige (mayor fin de los recurrentes vigentes que siguen después del inicio, la misma
		// regla de `contract_end_date`, sobre los que tienen fin: un ítem indefinido no aporta fin del que heredar).
		const contractEnd = contractEndOf(ctx.items.filter((item) => Boolean(item.end_date) && item.end_date! >= start));
		// D3 / MF-h: el ajuste de un producto existente termina con su ítem relacionado (`related_item_id`), no con el contrato, salvo
		// que el pedido traiga `end_date` o `term_months`. Si el relacionado termina después del fin que rige, ese fin es el tope.
		const relatedEnd =
			isRecurring && related && related.is_recurring !== false && related.end_date && related.end_date >= start ? related.end_date : null;
		const capEnd = relatedEnd && (!contractEnd || relatedEnd > contractEnd) ? relatedEnd : contractEnd;
		const termInput = ref.term_months !== undefined && ref.term_months !== null ? Number(ref.term_months) : null;
		let end: string;

		if (termInput !== null && (!Number.isInteger(termInput) || termInput < 1 || termInput > 120)) {
			p.error(`${field}.term_months`, 'El plazo debe ser un entero de meses entre 1 y 120');
			continue;
		}
		if (isRecurring) {
			const explicitEnd = typeof ref.end_date === 'string' ? ref.end_date : termInput !== null ? itemEndDate(start, termInput) : null;

			if (!explicitEnd && !relatedEnd && !contractEnd) {
				p.error(`${field}.end_date`, 'Indica la fecha de fin: el contrato no tiene ítems recurrentes vigentes de los que heredarla');
				continue;
			}
			end = explicitEnd ?? relatedEnd ?? contractEnd!;
			if (capEnd && end > capEnd) {
				p.warn(
					'term_exceeds_contract_capped',
					`"${productName}" terminaría el ${end}, después del contrato (${capEnd}): se acota al fin del contrato (D-B). Para extender, renueva`
				);
				end = capEnd;
			}
		} else end = typeof ref.end_date === 'string' ? ref.end_date : start;
		if (end < start) {
			p.error(`${field}.end_date`, `El fin (${end}) es anterior al inicio (${start})`);
			continue;
		}
		p.assertOpenPeriod(start, `El inicio de "${productName}"`);
		const categoria = sameProduct.length ? 'UPSELL' : 'CROSS-SELL';

		if (categoria === 'UPSELL') {
			p.warn(
				'upsell_of_existing_product',
				`"${productName}" ya existe en el contrato: se agrega como ítem nuevo (UPSELL). Si quieres cambiar cantidad o precio del existente, usa "Cambiar precio o cantidad"`
			);
		}
		const parent = related ?? firstLive;
		const term = monthsCeil(start, end);
		const annual = ref.price_entry_mode === 'annual';
		const quantity = num(ref.quantity);
		const billingFrequency = String(ref.billing_frequency ?? parent?.billing_frequency ?? 'Mensual');
		const billingMethod = String(ref.billing_method ?? parent?.billing_method ?? 'Anticipado');
		// Pricing v2: precio inline validado como al crear (tramos, métrica, mínimo/tope; medido + Anticipado salvo seat), o
		// precio de catálogo (etapa 3: activo, mismo producto y moneda; el ítem recibe una copia con `list_price_id`).
		const priceDto = (ref.price ?? null) as PriceSpecDto | null;
		const catalogId = typeof ref.price_id === 'string' && ref.price_id ? ref.price_id : null;
		const catalog = catalogId ? ctx.catalog_prices?.get(catalogId) : undefined;
		let priceSpec = priceDto && hasPricingModel({ price: priceDto }) ? normalizePriceSpec(priceDto as PriceSpec) : null;

		// Ítem cotizado con modelo de precio y sin precio en el pedido: se copia su modelo (como al crear desde cotización).
		if (!priceSpec && !catalogId && quoteItem?.price_spec && (rawRef.unit_price === undefined || rawRef.unit_price === null))
			priceSpec = normalizePriceSpec(quoteItem.price_spec);
		let priceInvalid = false;

		if (catalogId) {
			const catalogErrors = catalogPriceErrors({
				field,
				catalog,
				inline: Boolean(priceSpec),
				product_id: productId,
				// Multimoneda: el precio de catálogo debe estar en la moneda del ítem (400 price_currency_mismatch).
				contract_currency: currency,
			});

			for (const error of catalogErrors) p.error(error.field, error.message, error.code);
			if (catalogErrors.length) continue;
			priceSpec = normalizePriceSpec(catalog!.spec);
			if (isMetered(priceSpec) && billingMethod === 'Anticipado' && priceSpec.model !== 'seat') {
				p.error(`${field}.billing_method`, METERED_ADVANCE_MESSAGE);
				continue;
			}
		} else if (priceDto) {
			for (const error of validatePriceSpec(priceDto as PriceSpec)) {
				p.error(`${field}.price.${error.field}`, error.message);
				priceInvalid = true;
			}
			if (isMetered(priceDto as PriceSpec)) {
				const metricId = priceDto.billable_metric_id ?? null;
				const status = metricId ? ctx.billable_metrics?.get(metricId) : undefined;

				if (metricId && !status) {
					p.error(`${field}.price.billable_metric_id`, 'La métrica facturable no existe en el holding');
					priceInvalid = true;
				} else if (status && status !== 'active') {
					p.error(`${field}.price.billable_metric_id`, 'La métrica facturable está archivada');
					priceInvalid = true;
				}
				if (billingMethod === 'Anticipado' && priceDto.model !== 'seat') {
					p.error(`${field}.billing_method`, METERED_ADVANCE_MESSAGE);
					priceInvalid = true;
				}
			}
		}
		if (!priceSpec && (ref.unit_price === undefined || ref.unit_price === null)) {
			p.error(`${field}.unit_price`, 'Escribe el precio unitario');
			continue;
		}
		if (priceInvalid) continue;
		const unitInput = num(ref.unit_price);
		// Con modelo de precio, el unitario mensual es el equivalente a la cantidad base sin descuento (MRR/RSM/columnas de hoy).
		const unit = priceSpec
			? ContractDraftsService.equivalentMonthlyUnit(priceSpec, {
					quantity,
					billing_frequency: billingFrequency as BillingFrequency,
					is_recurring: isRecurring,
					term_months: term,
				})
			: annual
				? round6(unitInput / 12)
				: unitInput;
		const pct = Math.min(100, Math.max(0, num(ref.discount_value)));
		// Valor del ítem = lo que suman sus cuotas: tramo inicial por días + períodos completos (Σ facturas = TV, manual #8). El
		// mensual (MRR) lo deriva el trigger de `unit × qty`; `term_months` queda como entero de meses cubiertos.
		const months = isRecurring ? monthsBetween(start, end, ownAnchor ?? anchor) : term;
		const price = round2(unit * quantity * months);
		warnPossibleDuplicate(p, ctx.items, { product_id: productId, product_name: productName, account, start_date: start });
		categories.add(categoria);
		// ΔMRR en moneda de contrato (multimoneda: con la tasa pactada ítem → contrato del par, spec §5).
		mrrDelta += isRecurring
			? currency === contractCurrency
				? round2(unit * quantity * (1 - pct / 100))
				: toContractCurrency(
						unit * quantity * (1 - pct / 100),
						currency,
						contractCurrency,
						[...(ctx.contract.fx_item_rates ?? []), ...p.extraItemRates],
						start
					)
			: 0;
		newItems.push({
			key: p.newKey(),
			product_id: productId,
			product_name: productName,
			account,
			item_type: typeof ref.item_type === 'string' && ref.item_type ? ref.item_type : (parent?.item_type ?? null),
			unit_of_measure: typeof ref.unit_of_measure === 'string' && ref.unit_of_measure ? ref.unit_of_measure : (parent?.unit_of_measure ?? null),
			categoria,
			quantity,
			unit_price: annual && !priceSpec ? null : unit,
			annual_unit_price: annual && !priceSpec ? unitInput : round6(unit * 12),
			price_entry_mode: annual && !priceSpec ? 'annual' : 'monthly',
			discount_type: pct > 0 ? 'Porcentaje' : null,
			discount_value: pct,
			price,
			final_price: round2(price * (1 - pct / 100)),
			currency,
			billing_frequency: billingFrequency,
			billing_method: billingMethod,
			is_recurring: isRecurring,
			start_date: start,
			end_date: end,
			term_months: term,
			related_item_id: related?.id ?? null,
			// Producto que el contrato ya tiene, agregado como ajuste del existente: son unidades (con su propio precio), nunca un ajuste de precio.
			...(related && categoria === 'UPSELL' ? adjustmentMark('quantity', 0, 0) : {}),
			renews_item_id: null,
			booking_date: p.effective,
			auto_renew: false,
			price_id: null,
			quote_item_id: quoteItem?.id ?? null,
			price_spec: priceSpec,
			list_price_id: catalog?.id ?? null,
			price_name: catalog?.name ?? null,
			billing_anchor_day: ownAnchor,
		});
	}
	for (const item of newItems) p.insertItem(item);
	p.addGeneratedInvoices(newItems, req.change.first_period_invoice ?? 'cycle');
	p.closeHeaders('Alta de ítem');
	p.mrrDelta = round2(mrrDelta);
	const type = categories.size === 1 && categories.has('CROSS-SELL') ? 'CROSS_SELL' : 'UPSELL';

	return p.finish({
		type,
		subtype: categories.size > 1 ? 'mixed' : null,
		title: type === 'CROSS_SELL' ? 'Producto nuevo (cross-sell)' : 'Alta de ítem (upsell)',
		description: `Se agregó ${newItems.map((item) => `${item.product_name} ${item.quantity} × ${money(item.unit_price ?? num(item.annual_unit_price) / 12)}`).join(', ')} desde el ${p.effective}: MRR +${money(mrrDelta)}`,
		amount_delta: round2(mrrDelta),
		items_affected: [],
		metadata: {
			first_period_invoice: req.change.first_period_invoice ?? 'cycle',
			own_cycle_items: newItems.filter((item) => item.billing_anchor_day).map((item) => item.key),
			quote_items: newItems.map((item) => item.quote_item_id).filter(Boolean),
			// Multimoneda: monedas de los ítems nuevos, tasas agregadas y si el alta encendió el flag.
			...(p.multicurrency
				? {
						currencies: [...new Set(newItems.map((item) => upperCode(item.currency)))],
						fx_item_rates_added: p.extraItemRates.length,
						fx_invoice_rates_added: p.extraInvoiceRates.length,
						multicurrency_enabled: enableMulticurrency,
					}
				: {}),
		},
	});
}

/**
 * Multimoneda en `item_add` (spec §6): `fx_item_rates[]` (pactadas ítem → contrato) y `fx_invoice_rates[]` (moneda del ítem → factura) del
 * pedido se agregan a las guardadas (`insert_fx_rates`) y el generador del preview ya las usa. Sin fechas = desde la fecha efectiva sin fin.
 */
function addChangeRates(p: Planner, contractCurrency: string, invoiceCurrency: string, itemCurrencies?: string[]) {
	const change = p.req.change;
	const itemRates = (change.fx_item_rates ?? []).map((rate, index) => {
		const from = upperCode(rate.from_currency);

		if (!p.multicurrency)
			p.error(
				`change.fx_item_rates.${index}`,
				'Las tasas ítem → contrato solo aplican a contratos multimoneda',
				MULTICURRENCY_CODES.multicurrency_not_enabled
			);
		if (!from || from === contractCurrency)
			p.error(`change.fx_item_rates.${index}.from_currency`, `La tasa ítem → contrato es de una moneda distinta de ${contractCurrency}`);

		return {
			purpose: 'item' as const,
			from_currency: from,
			to_currency: contractCurrency,
			rate: Number(rate.rate),
			period_start: rate.period_start ?? p.effective,
			period_end: rate.period_end ?? '9999-12-31',
		};
	});
	const foreign = [
		...new Set(
			(
				itemCurrencies ??
				((change.items ?? []) as Array<Record<string, unknown>>).map(
					(item) => upperCode(item.currency) || (p.req.origin?.type === 'quote' ? upperCode(p.ctx.quote?.currency) : '') || contractCurrency
				)
			).filter((code) => code !== invoiceCurrency)
		),
	];
	const invoiceRates = (change.fx_invoice_rates ?? []).map((rate, index) => {
		const from = upperCode(rate.from_currency) || (foreign.length === 1 ? foreign[0] : '');

		if (!from) p.error(`change.fx_invoice_rates.${index}.from_currency`, 'Indica de qué moneda es la tasa (hay más de un par)');
		else if (from === invoiceCurrency)
			p.error(`change.fx_invoice_rates.${index}.from_currency`, `Se factura en ${invoiceCurrency}: esa moneda no lleva tasa de facturación`);

		return {
			purpose: 'invoice' as const,
			from_currency: from,
			to_currency: invoiceCurrency,
			rate: Number(rate.rate),
			period_start: rate.period_start ?? p.effective,
			period_end: rate.period_end ?? '9999-12-31',
		};
	});

	if (invoiceRates.length && p.ctx.contract.fx_invoice_policy !== 'fixed')
		p.error('change.fx_invoice_rates', 'El contrato factura con tipo de cambio del día: cambia la política en Condiciones de facturación');
	const rates = [...itemRates, ...invoiceRates];

	if (rates.length) p.ops.push({ kind: 'insert_fx_rates', rates });
	p.extraItemRates.push(...itemRates.map((rate) => ({ ...rate, created_at: '9999' })));
	p.extraInvoiceRates.push(...invoiceRates.map((rate) => ({ ...rate, created_at: '9999' })));
}

/**
 * `multicurrency { enabled }` (spec-multimoneda §6): enciende o apaga `requires_multicurrency_billing`. Encender no toca ítems, facturas ni
 * RSM (evento `MULTICURRENCY_ENABLED`). Apagar con algún ítem —vivo o histórico— en otra moneda que la del contrato se bloquea
 * (`foreign_currency_items_present`; el validador de contratos también lo rechaza); sin ellos, evento `MULTICURRENCY_DISABLED`.
 */
export function planMulticurrency(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'multicurrency');
	const enabled = req.change.enabled;
	const current = ctx.contract.requires_multicurrency_billing === true;
	const contractCurrency = upperCode(ctx.contract.contract_currency);

	p.assertState();
	if (typeof enabled !== 'boolean') p.error('change.enabled', 'Indica si se activa (true) o se desactiva (false) la facturación multimoneda');
	else if (enabled === current)
		p.error('change.enabled', current ? 'El contrato ya factura ítems en distintas monedas' : 'El contrato ya factura todo en su moneda');
	if (enabled === false) {
		const foreign = ctx.items.filter((item) => (upperCode(item.currency) || contractCurrency) !== contractCurrency);

		if (foreign.length)
			p.block(
				MULTICURRENCY_CODES.foreign_currency_items_present,
				`No se puede desactivar multimoneda: ${foreign.length === 1 ? 'el ítem' : 'los ítems'} ${foreign
					.map((item) => `"${item.product_name ?? item.id}" (${upperCode(item.currency)})`)
					.join(', ')} ${foreign.length === 1 ? 'está' : 'están'} en otra moneda que la del contrato (${contractCurrency})`,
				'Los ítems en otra moneda (vigentes o históricos) mantienen el contrato multimoneda'
			);
	}
	if (typeof enabled === 'boolean' && enabled !== current) {
		p.multicurrencyAfter = enabled;
		p.ops.push({ kind: 'set_multicurrency', enabled });
	}

	return p.finish({
		type: enabled ? 'MULTICURRENCY_ENABLED' : 'MULTICURRENCY_DISABLED',
		subtype: null,
		title: enabled ? 'Multimoneda activada' : 'Multimoneda desactivada',
		description: enabled
			? `${ctx.contract.contract_number ?? 'El contrato'} puede facturar ítems en distintas monedas desde el ${p.effective}`
			: `${ctx.contract.contract_number ?? 'El contrato'} vuelve a facturar todo en ${contractCurrency} desde el ${p.effective}`,
		amount_delta: 0,
		items_affected: [],
		metadata: { requires_multicurrency_billing: { before: current, after: enabled === true } },
	});
}

/**
 * Pacto materializado por `…/scheduled-changes/:changeId/apply` (§9.3.6): `on_date` → la fila pasa a `applied` con el valor usado;
 * `every_n_months` → nace una hija `applied` (`parent_id`) y la madre avanza `next_effective_date` un intervalo. El evento se liga al
 * escribir (`applied_event_id`). `on_renewal` lo registra `planRenewal` en su ciclo de pactos.
 */
function recordPactApplication(p: Planner) {
	const pact = p.options.scheduled_change;

	if (!pact || pact.trigger === 'on_renewal') return;
	const row = (p.ctx.scheduled_changes ?? []).find((entry) => entry.id === pact.id);

	if (!row) return;
	if (pact.trigger === 'every_n_months') {
		p.ops.push({
			kind: 'insert_scheduled_change',
			row: {
				contract_item_ref: row.contract_item_id,
				group_key: row.group_key,
				parent_id: row.id,
				trigger: 'every_n_months',
				effective_date: pact.effective_date,
				kind: row.kind,
				value: row.value,
				status: 'applied',
				status_reason: null,
				applied_value: pact.value,
				origin: { type: 'scheduled_change', parent_id: row.id },
				notes: p.req.notes ?? null,
			},
		});
		if (pact.effective_date && pact.interval_months)
			p.ops.push({
				kind: 'update_scheduled_change',
				id: row.id,
				set: { next_effective_date: addMonths(pact.effective_date, pact.interval_months) },
			});
	} else p.ops.push({ kind: 'update_scheduled_change', id: row.id, set: { status: 'applied', applied_value: pact.value } });
	p.extras.scheduled_changes = {
		applied: [{ id: row.id, kind: row.kind, item_id: row.contract_item_id, value: row.value, applied_value: pact.value, trigger: row.trigger }],
		skipped: [],
		created: [],
	};
}

/** `quote_item_id` de un ítem del pedido: debe ser de la cotización de origen (400 si no). */
function quoteItemOf(p: Planner, ref: Record<string, unknown>, field: string): QuoteItemRow | null {
	const id = typeof ref.quote_item_id === 'string' && ref.quote_item_id ? ref.quote_item_id : null;

	if (!id) return null;
	if (p.req.origin?.type !== 'quote') {
		p.error(`${field}.quote_item_id`, 'El ítem de cotización solo se usa con origen cotización (origin.type = quote)');

		return null;
	}
	const row = p.ctx.quote_items?.get(id) ?? null;

	if (!row || row.quote_id !== p.req.origin.quote_id) p.error(`${field}.quote_item_id`, 'El ítem no pertenece a la cotización de origen');

	return row && row.quote_id === p.req.origin.quote_id ? row : null;
}

interface RetermResult {
	categoria: 'UPSELL' | 'DOWNSELL' | 'RENEWAL';
	mrr_delta: number;
	engine_item: NewItemRow;
	reterm: {
		item_id: string;
		cut: string;
		frequency_before: string | null;
		frequency_after: string;
		term_before: number | null;
		term_after: number;
	};
}

/**
 * §9.3.7 · cambio de frecuencia o término (S3-15): el ítem madre (y sus ajustes co-terminados) se corta al **próximo inicio de período**
 * (`end_date` = corte − 1, `renewed_by_item_id`), nace un **RENEWAL** con la frecuencia/plazo nuevos al mismo mensual (+ ajuste
 * UPSELL/DOWNSELL si cambia el precio) y una fila `contract_scheduled_changes` `applied` (`billing_frequency` = meses / `term`). Las PE del
 * original desde el corte pierden sus líneas; el generador crea las del ítem nuevo (fusión F3). Emitidas después del corte →
 * `issued_after_effective_date` con fecha sugerida.
 */
function planReterm(
	p: Planner,
	item: ChangeItemRow,
	ref: Record<string, unknown>,
	field: string,
	contractAnchor: number,
	quoteItem: QuoteItemRow | null
): RetermResult | null {
	const { ctx } = p;
	const anchor = anchorOfItem(item, contractAnchor);
	const cut = nextPeriodStart(engineShape(item), anchor, p.effective);

	if (!cut || !item.end_date || cut > item.end_date) {
		p.error(`${field}.item_id`, `"${item.product_name}" no tiene un próximo período antes de su fin (${item.end_date}): renuévalo`);

		return null;
	}
	p.assertOpenPeriod(cut, `El corte de "${item.product_name}"`);
	const groups = buildItemGroups(ctx.items, addDays(cut, -1));
	const group = groups.find((row) => row.item_ids.includes(item.id));
	// Ajustes vivos al corte: terminan con el original (D3/MF-h), así que se cortan y se absorben con él aunque su fin guardado difiera
	// (legado); su valor ya está en el grupo que parte el RENEWAL. Los desalineados se avisan (`adjustment_end_mismatch`).
	const children = ctx.items.filter(
		(row) =>
			row.related_item_id === item.id &&
			DELTA_CATEGORIES.has(row.categoria ?? '') &&
			!row.churn_date &&
			!row.renewed_by_item_id &&
			(row.end_date ?? '9999-12-31') >= cut &&
			(row.start_date ?? '') < cut
	);
	const misaligned = children.filter((row) => row.end_date !== item.end_date);

	if (misaligned.length)
		p.warn(
			'adjustment_end_mismatch',
			`"${item.product_name}" tiene ${misaligned.length} ajuste(s) con un fin distinto al suyo (${misaligned
				.map((row) => `${row.categoria} hasta el ${row.end_date ?? 'sin fin'}`)
				.join('; ')}): se cortan junto con el ítem y quedan en la renegociación`
		);
	const cutIds = new Set([item.id, ...children.map((child) => child.id)]);
	const frontier = ctx.invoices
		.filter(isIssued)
		.flatMap((invoice) => invoice.lines)
		.filter((line) => line.contract_item_id && cutIds.has(line.contract_item_id) && (line.billing_period_end ?? '') >= cut)
		.map((line) => line.billing_period_end ?? '')
		.sort()
		.reverse()[0];

	if (frontier)
		p.block(
			'issued_after_effective_date',
			`"${item.product_name}" ya está facturado en firme hasta el ${frontier}: el corte (${cut}) cae en un período emitido`,
			`Usa fecha efectiva ${addDays(frontier, 1)} o posterior; lo emitido se corrige con nota de crédito`
		);
	p.assertNoUnified(cutIds, cut);
	const quantity = group?.quantity ?? num(item.quantity);
	const mrr = group?.mrr ?? itemMonthly(item);
	// Valor vigente como dato (29-11): el precio del ítem o el que dejó el último ajuste de precio; MRR ÷ cantidad solo como último recurso.
	const vigente = currentListPrice(ctx.items, item, { quantity, mrr, item_ids: [...cutIds] }, addDays(cut, -1));
	const pct = vigente.pct;
	const unit = round6(vigente.unit);
	const frequencyAfter = String(ref.billing_frequency ?? item.billing_frequency ?? 'Mensual');
	const termAfter = ref.term_months !== undefined && ref.term_months !== null ? Number(ref.term_months) : monthsCeil(cut, item.end_date);
	const end = itemEndDate(cut, termAfter);
	const key = p.newKey();
	const annual = item.price_entry_mode === 'annual';
	const price = round2(unit * quantity * termAfter);
	const renewalRow: NewItemRow = {
		key,
		product_id: item.product_id,
		product_name: item.product_name ?? 'Producto',
		account: item.account,
		item_type: item.item_type,
		unit_of_measure: item.unit_of_measure,
		categoria: 'RENEWAL',
		quantity,
		unit_price: annual ? null : unit,
		annual_unit_price: round6(unit * 12),
		price_entry_mode: annual ? 'annual' : 'monthly',
		discount_type: pct > 0 ? 'Porcentaje' : null,
		discount_value: pct,
		price,
		final_price: round2(price * (1 - pct / 100)),
		currency: item.currency ?? ctx.contract.contract_currency,
		billing_frequency: frequencyAfter,
		billing_method: item.billing_method ?? 'Anticipado',
		is_recurring: true,
		start_date: cut,
		end_date: end,
		term_months: termAfter,
		related_item_id: null,
		renews_item_id: item.id,
		booking_date: p.effective,
		auto_renew: item.auto_renew,
		price_id: item.price_id,
		quote_item_id: quoteItem?.id ?? null,
		billing_anchor_day: validAnchorDay(item.billing_anchor_day),
	};

	p.insertItem(renewalRow);
	const unitNew = ref.price_entry_mode === 'annual' ? round6(num(ref.unit_price) / 12) : num(ref.unit_price);
	const pctNew = ref.discount_value !== undefined && ref.discount_value !== null ? num(ref.discount_value) : pct;
	const delta = unifiedDelta({
		current_quantity: quantity,
		current_mrr: round2(unit * quantity * (1 - pct / 100)),
		new_quantity: num(ref.quantity) || quantity,
		new_unit_price: unitNew || unit,
		discount_pct: pctNew,
	});

	if (delta && delta.monthly_new <= 0) {
		p.error(`${field}.quantity`, 'El mensual nuevo debe ser mayor que 0; para quitar el producto usa item_remove');

		return null;
	}
	if (delta)
		p.insertItem({
			...renewalRow,
			...adjustmentMark(
				adjustmentKindOf(delta.quantity_delta, unit * (1 - pct / 100), (unitNew || unit) * (1 - pctNew / 100)),
				unitNew || unit,
				pctNew
			),
			key: p.newKey(),
			categoria: delta.categoria,
			quantity: delta.quantity,
			unit_price: delta.unit_price,
			annual_unit_price: round6(delta.unit_price * 12),
			price_entry_mode: 'monthly',
			discount_type: null,
			discount_value: 0,
			price: round2(delta.mrr_delta * termAfter),
			final_price: round2(delta.mrr_delta * termAfter),
			related_item_id: key,
			renews_item_id: null,
			auto_renew: false,
			price_id: null,
		});
	// El original y sus ajustes co-terminados terminan el día antes del corte (mismo mensual: valor = mensual × meses que quedan).
	for (const row of [item, ...children]) {
		const start = row.start_date ?? cut;
		const termBefore = monthsCeil(start, addDays(cut, -1));
		const finalAfter = round2(itemMonthly(row) * termBefore);
		const oldTerm = num(row.term_months);

		p.ops.push({
			kind: 'update_item',
			item_id: row.id,
			set: {
				end_date: addDays(cut, -1),
				term_months: termBefore,
				final_price: finalAfter,
				price: oldTerm > 0 ? round2((num(row.price) * termBefore) / oldTerm) : finalAfter,
				renewed_by_key: key,
			},
		});
		const after = p.itemsAfter.find((entry) => entry.id === row.id)!;

		after.end_date = addDays(cut, -1);
		after.term_months = termBefore;
		after.final_price = finalAfter;
		after.renewed_by_item_id = key;
		p.adjusted.push({ ...previewOf(after), renews_item_id: null });
	}
	// Por Emitir del original desde el corte: se quitan sus líneas (el generador crea las del RENEWAL).
	for (const invoice of ctx.invoices.filter(isEditablePending)) {
		const lines = invoice.lines.filter(
			(line) => line.contract_item_id && cutIds.has(line.contract_item_id) && (line.billing_period_start ?? '') >= cut
		);

		if (!lines.length || p.skipPartial(invoice)) continue;
		for (const line of lines) p.deleteLine(invoice, line);
	}
	// Pacto registrado (aplicado en el acto): frecuencia en meses y/o plazo nuevo.
	const groupKey = `group:reterm:${item.id}`;
	const frequencyChanged = frequencyAfter !== (item.billing_frequency ?? 'Mensual');
	const termChanged = ref.term_months !== undefined && ref.term_months !== null;
	const pacts: Array<{ kind: 'billing_frequency' | 'term'; value: number }> = [
		...(frequencyChanged
			? [{ kind: 'billing_frequency' as const, value: BILLING_FREQUENCY_MONTHS[frequencyAfter as BillingFrequency] ?? 1 }]
			: []),
		...(termChanged ? [{ kind: 'term' as const, value: termAfter }] : []),
	];
	const isPactApply = p.options.scheduled_change && p.options.scheduled_change.trigger !== 'on_renewal';

	if (!isPactApply)
		for (const pact of pacts)
			p.ops.push({
				kind: 'insert_scheduled_change',
				row: {
					contract_item_ref: item.id,
					group_key: pacts.length > 1 ? groupKey : null,
					parent_id: null,
					trigger: 'on_date',
					effective_date: cut,
					kind: pact.kind,
					value: pact.value,
					status: 'applied',
					status_reason: null,
					applied_value: pact.value,
					origin: { ...(p.req.origin ?? { type: 'manual' }) },
					notes: p.req.reason ?? null,
				},
			});
	p.touchRsm(cut);

	return {
		categoria: delta ? delta.categoria : 'RENEWAL',
		mrr_delta: delta ? p.toContract(delta.mrr_delta, item.currency, cut) : 0,
		engine_item: {
			...renewalRow,
			quantity: delta ? num(ref.quantity) || quantity : quantity,
			unit_price: delta ? unitNew || unit : unit,
			discount_type: (delta ? pctNew : pct) > 0 ? 'Porcentaje' : null,
			discount_value: delta ? pctNew : pct,
			final_price: round2((delta ? delta.monthly_new : round2(unit * quantity * (1 - pct / 100))) * termAfter),
		},
		reterm: {
			item_id: item.id,
			cut,
			frequency_before: item.billing_frequency,
			frequency_after: frequencyAfter,
			term_before: item.term_months,
			term_after: termAfter,
		},
	};
}

/**
 * Cuotas del motor para un ítem existente con modelo de precio a una cantidad (y descuento) nuevos, indexadas por inicio de período: cada una
 * trae las filas del ítem en ese período según su `invoice_line_mode` (`single` o `per_tier`) con el desglose recalculado. `consumption` =
 * consumos registrados por período (Huecos F4-C): esos períodos se tarifan con la cantidad registrada (monto informado, descuento y origen
 * `consumption`/`estimated` del consumo, sin prorrateo, igual que `repriceConsumptionLine`) y conservan una fila por tramo en `per_tier`.
 */
function pricedItemInvoicesByPeriod(
	p: Planner,
	item: ChangeItemRow,
	spec: PriceSpec,
	quantity: number,
	pct: number,
	consumption: ConsumptionInput[] = []
): Map<string, PreviewInvoice> {
	const byPeriod = pricedPeriodsOf(p, item, spec, quantity, pct, []);

	if (consumption.length) {
		// El motor solo lee consumos en precios medidos: el período con consumo registrado se tarifa como medido con esa cantidad.
		const recorded = pricedPeriodsOf(p, item, { ...spec, quantity_type: 'metered' }, quantity, pct, consumption);

		for (const entry of consumption) {
			const period = String(entry.period_start).slice(0, 10);
			const priced = recorded.get(period);

			if (priced) byPeriod.set(period, priced);
		}
	}

	return byPeriod;
}

function pricedPeriodsOf(
	p: Planner,
	item: ChangeItemRow,
	spec: PriceSpec,
	quantity: number,
	pct: number,
	consumption: ConsumptionInput[]
): Map<string, PreviewInvoice> {
	const engine = generateInvoices({
		contract: p.engineContractAfter(),
		items: [
			{
				key: item.id,
				product_id: item.product_id,
				product_name: item.product_name ?? 'Producto',
				account: item.account,
				quantity,
				unit_price: num(item.unit_price ?? num(item.annual_unit_price) / 12),
				discount_value: pct,
				discount_type: pct > 0 ? 'Porcentaje' : null,
				billing_frequency: item.billing_frequency ?? 'Mensual',
				billing_method: item.billing_method ?? 'Anticipado',
				start_date: item.start_date!,
				term_months: item.term_months,
				end_date: item.end_date,
				is_recurring: true,
				final_price: item.final_price,
				price: spec,
				currency: item.currency,
				billing_anchor_day: validAnchorDay(item.billing_anchor_day),
				consumption,
			},
		],
	});
	const byPeriod = new Map<string, PreviewInvoice>();

	for (const invoice of engine.invoices) {
		for (const periodStart of new Set(invoice.lines.map((line) => line.billing_period_start))) {
			const lines = invoice.lines.filter((line) => line.billing_period_start === periodStart);
			const subtotal = round2(lines.reduce((sum, line) => sum + line.subtotal, 0));
			const tax = round2(lines.reduce((sum, line) => sum + line.tax_amount, 0));

			byPeriod.set(periodStart, {
				...invoice,
				billing_period_start: periodStart,
				billing_period_end: lines[0].billing_period_end,
				lines,
				subtotal: lines.length === invoice.lines.length ? invoice.subtotal : subtotal,
				tax: lines.length === invoice.lines.length ? invoice.tax : tax,
				total: lines.length === invoice.lines.length ? invoice.total : round2(subtotal + tax),
			});
		}
	}

	return byPeriod;
}

/**
 * Consumos registrados de un ítem en sus Por Emitir desde `from` (uno por período), como entrada del motor: cantidad, monto informado,
 * descuento y estimado del consumo (`consumption_entries`); sin fila de consumo, la cantidad de las filas del período.
 */
function recordedConsumption(ctx: ChangeContext, itemId: string, from: string): ConsumptionInput[] {
	const byPeriod = new Map<string, ConsumptionInput>();
	const lines = ctx.invoices
		.filter((invoice) => isEditablePending(invoice) && !isPartialBilled(invoice))
		.flatMap((invoice) => invoice.lines)
		.filter((line) => line.contract_item_id === itemId && isConsumptionLine(line) && (line.billing_period_start ?? '') >= from);

	for (const line of lines) {
		const period = line.billing_period_start!;

		if (byPeriod.has(period)) continue;
		const rows = lines.filter((row) => row.billing_period_start === period);

		byPeriod.set(period, {
			period_start: period,
			quantity: line.consumption?.quantity ?? rows.reduce((sum, row) => sum + num(row.quantity), 0),
			amount_override: line.consumption?.amount_override ?? null,
			unit_price: line.consumption?.unit_price ?? null,
			apply_item_discount: line.consumption?.apply_item_discount !== false,
			is_estimated: line.quantity_source === 'estimated' || line.consumption?.is_estimated === true,
		});
	}

	return [...byPeriod.values()];
}

/**
 * Regla del pedido de `item_change` (23-11, CTR-2026-223): `unit_price` es el unitario **de lista, antes del descuento**, y `discount_value`
 * el % que queda. Si el ítem tiene descuento % y el pedido trae un unitario sin `discount_value`, no se puede saber si ese unitario ya trae
 * el descuento (un cliente envió el neto y la API volvió a descontarlo: un upsell +1 quedó como DOWNSELL): se exige explícito, nunca se
 * adivina. Sin unitario en el pedido (solo plazo o frecuencia) o sin descuento % en el ítem no hay ambigüedad.
 */
function assertExplicitDiscount(p: Planner, item: ChangeItemRow, ref: Record<string, unknown>, field: string): boolean {
	const pct = item.discount_type === 'Porcentaje' ? num(item.discount_value) : 0;
	const hasUnit = ref.unit_price !== undefined && ref.unit_price !== null;
	const hasDiscount = ref.discount_value !== undefined && ref.discount_value !== null;

	if (pct <= 0 || !hasUnit || hasDiscount) return true;
	p.error(
		`${field}.discount_value`,
		`"${item.product_name}" tiene ${pct} % de descuento: indica el descuento del cambio. El unitario va antes del descuento; para mantenerlo, indica ${pct} %`,
		'discount_value_required'
	);

	return false;
}

/**
 * Upsell de cantidad al mismo unitario (Domi 23-11): qué Por Emitir del producto se actualizan en su línea (44 → 45) y qué tramo previo
 * queda fuera. `head_end` = último día que NO cabe en una línea reescribible: el fin de lo ya emitido o el fin del período en que cae la
 * fecha efectiva (null si el cambio parte en un inicio de período sin facturar). Devuelve null (y el cambio va con su línea propia, como
 * antes) si alguna factura con líneas del producto desde ahí no se puede reescribir sin perder cobro: no es una Por Emitir editable, está
 * facturada por OC, no tiene la línea del ítem, esa línea está editada a mano o tiene consumo, o las líneas no llegan al fin del ítem.
 */
function quantityUpsellMerge(
	ctx: ChangeContext,
	item: ChangeItemRow,
	groupIds: Set<string>,
	start: string,
	frontier: string | undefined,
	anchor: number,
	/** Fin del tramo del producto que factura este ítem (`productLineAt`): las líneas posteriores son de su renovación, otro tramo. */
	until: string | null = null
): { head_end: string | null; rows: Array<{ invoice: ChangeInvoiceRow; base: ChangeInvoiceLineRow; others: ChangeInvoiceLineRow[] }> } | null {
	// El primer período del ítem también cuenta como inicio de período (11-12, CTR-2026-193): un aumento que parte el mismo día que el ítem
	// (el de una renovación, o uno nuevo) no tiene tramo previo. Con `nextPeriodStart`, que excluye el primero, ese período quedaba como
	// "tramo previo" y su diferencia salía como línea aparte en la factura siguiente.
	const next = periodStartOnOrAfter(engineShape(item), anchor, start) ?? start;
	const headEnd =
		[next !== start ? addDays(next, -1) : null, frontier && start <= frontier ? frontier : null]
			.filter((day): day is string => Boolean(day))
			.sort()
			.at(-1) ?? null;
	const from = headEnd ? addDays(headEnd, 1) : start;
	// Solo las facturas del tramo de este ítem (11-12, CTR-2026-193): con el producto ya renovado y todavía vigente, las Por Emitir del año
	// siguiente llevan la línea del ítem de la renovación, no la de este. Mirarlas hacía fallar la regla "una línea del ítem por factura" y
	// el aumento de lo que le queda a este ítem entraba como línea aparte. El ítem de la renovación actualiza las suyas en su propia pasada.
	const scoped = (line: ChangeInvoiceLineRow) =>
		Boolean(
			line.contract_item_id &&
				groupIds.has(line.contract_item_id) &&
				(line.billing_period_start ?? '') >= from &&
				(!until || (line.billing_period_start ?? '') <= until)
		);
	const holders = ctx.invoices.filter(
		(invoice) =>
			invoice.status !== 'Cancelada' && !invoice.voided && !/^(NC|ND)$/i.test(invoice.document_type ?? '') && invoice.lines.some(scoped)
	);
	const rows: Array<{ invoice: ChangeInvoiceRow; base: ChangeInvoiceLineRow; others: ChangeInvoiceLineRow[] }> = [];

	for (const invoice of holders) {
		const lines = invoice.lines.filter(scoped);
		const bases = lines.filter((line) => line.contract_item_id === item.id);
		const [base] = bases;

		if (!isEditablePending(invoice) || isPartialBilled(invoice) || bases.length !== 1) return null;
		if (!base.billing_period_start || !base.billing_period_end) return null;
		if (lines.some((line) => line.quantity_source === 'manual' || isConsumptionLine(line))) return null;
		rows.push({ invoice, base, others: lines.filter((line) => line !== base) });
	}
	const covered = rows
		.map((row) => row.base.billing_period_end!)
		.sort()
		.at(-1);

	return rows.length && item.end_date && covered! >= item.end_date ? { head_end: headEnd, rows } : null;
}

/** +1 si la cotización de origen es de upsell, −1 si es de downsell (traen la diferencia); null en el resto (renegociación, sin tipo). */
export function quoteDirection(quoteType: string | null | undefined): 1 | -1 | null {
	const compact = (quoteType ?? '').toLowerCase().replace(/[\s_-]+/g, '');

	if (compact.includes('down')) return -1;
	if (compact.includes('upsel')) return 1;

	return null;
}

export function planItemChange(ctx: ChangeContext, req: ContractChangeRequestDto, options: PlanOptions = {}): ChangePlan {
	const p = new Planner(ctx, req, 'item_change', options);
	const refs = [...((req.change.items ?? []) as Array<Record<string, unknown>>)];
	const anchor = anchorDayOf(ctx.contract, ctx.items);
	// Ítem ya renovado que sigue vigente (la renovación automática corre 30 días antes del fin, Domi 13-11): un cambio de precio o cantidad
	// pedido a mano aplica a lo que le queda al ítem y, con los mismos valores, al ítem de su renovación desde que parte. Antes se bloqueaba.
	const itemDates: Record<string, string> = { ...(options.item_effective_dates ?? {}) };
	const renewedIds = new Set(options.renewed_item_ids ?? []);

	if (!options.scheduled_change) {
		for (const ref of [...refs]) {
			const item = ctx.items.find((row) => row.id === String(ref.item_id ?? ''));
			const successor = item?.renewed_by_item_id ? ctx.items.find((row) => row.id === item.renewed_by_item_id) : null;
			const plain = ref.billing_frequency === undefined && ref.term_months === undefined && ref.end_date === undefined;

			if (!item || !successor || !plain || item.churn_date || !item.end_date || item.end_date < p.effective || !successor.start_date) continue;
			if (successor.churn_date || successor.renewed_by_item_id || refs.some((row) => row.item_id === successor.id)) continue;
			renewedIds.add(item.id);
			refs.push({ ...ref, item_id: successor.id });
			itemDates[successor.id] = successor.start_date;
			p.warn(
				'renewed_item_change',
				`"${item.product_name}" ya está renovado: el cambio rige hasta su fin (${item.end_date}) y también en su renovación, desde el ${successor.start_date}`
			);
		}
	}
	const groups = buildItemGroups(ctx.items, p.effective);
	const newItems: NewItemRow[] = [];
	const categories = new Set<string>();
	const subtypes = new Set<string>();
	const reterms: RetermResult['reterm'][] = [];
	/** Rebajas con fecha anterior a facturas emitidas en modo `compensate_next`: se compensan al final, con todas las líneas ya reescritas. */
	const retroactiveDownsells: CompensationInput[] = [];
	const productChanges: ProductChange[] = [];
	/** Ítems cuyo cambio de MRR ya se sumó al evento (para no contar dos veces un producto con dos tramos). */
	const mrrCounted = new Set<string>();
	let mrrDelta = 0;

	p.assertState();
	assertQuoteOrigin(p);
	if (!refs.length) p.error('change.items', 'Indica al menos un ítem a cambiar');
	for (const [index, ref] of refs.entries()) {
		const field = `change.items.${index}`;
		const item = p.findItem(String(ref.item_id ?? ''), `${field}.item_id`);
		const quoteItem = quoteItemOf(p, ref, field);

		if (!item) continue;
		if (ref.end_date !== undefined && ref.end_date !== null) {
			p.error(
				`${field}.end_date`,
				'Cambiar el fin del ítem es renovar (extender) o dar de baja (acortar, item_remove): no es un cambio de precio o cantidad'
			);
		}
		if (item.is_recurring === false || !item.start_date) {
			p.error(`${field}.item_id`, `"${item.product_name}" no es recurrente o no tiene inicio: edítalo como corrección`);
			continue;
		}
		if (!p.assertRemovable(item, renewedIds.has(item.id))) continue;
		const effective = itemDates[item.id] ?? p.effective;
		const group = (effective === p.effective ? groups : buildItemGroups(ctx.items, effective)).find((row) => row.item_ids.includes(item.id));

		if (!group) {
			p.error(`${field}.item_id`, `"${item.product_name}" no está vigente a la fecha efectiva (${effective})`);
			continue;
		}
		// MF-b / Huecos #4b: ítem con modelo de precio (tramos, paquete, asiento, medido): el precio lo fija el motor para la cantidad nueva
		// (mensual equivalente), no el unitario del pedido; las Por Emitir se re-tarifan con sus filas (single / per_tier) y su desglose.
		const spec = priceSpecFromRow(item.raw);
		const pricedSpec = spec && !isStandardFixed(spec) ? spec : null;

		// Con modelo de precio el unitario del pedido no se usa (lo fija el motor): no hay nada que desambiguar.
		if (!pricedSpec && !assertExplicitDiscount(p, item, ref, field)) continue;
		// §9.3.7: frecuencia o plazo nuevos → corte al próximo período + RENEWAL (+ ajuste si cambia el precio).
		const frequencyChanged =
			ref.billing_frequency !== undefined && ref.billing_frequency !== null && ref.billing_frequency !== (item.billing_frequency ?? 'Mensual');

		if (frequencyChanged || (ref.term_months !== undefined && ref.term_months !== null)) {
			const result = planReterm(p, item, ref, field, anchor, quoteItem);

			if (!result) continue;
			categories.add(result.categoria);
			subtypes.add('RENEGOTIATION');
			mrrDelta += result.mrr_delta;
			newItems.push(result.engine_item);
			reterms.push(result.reterm);
			continue;
		}
		const itemAnchor = anchorOfItem(item, anchor);
		const annual = ref.price_entry_mode === 'annual';
		let unitNew = annual ? round6(num(ref.unit_price) / 12) : num(ref.unit_price);
		const pct =
			ref.discount_value !== undefined && ref.discount_value !== null
				? num(ref.discount_value)
				: item.discount_type === 'Porcentaje'
					? num(item.discount_value)
					: 0;

		if (pricedSpec) {
			const quantityNew = num(ref.quantity);
			const monthlyNew = pricedMonthlyEquivalent(
				pricedSpec,
				{
					quantity: quantityNew,
					billing_frequency: (item.billing_frequency ?? 'Mensual') as BillingFrequency,
					is_recurring: true,
					term_months: item.term_months,
				},
				pct
			);
			const unitEngine = quantityNew > 0 && pct < 100 ? round6(monthlyNew / (quantityNew * (1 - pct / 100))) : 0;

			if (ref.unit_price !== undefined && ref.unit_price !== null && Math.abs(unitEngine - unitNew) > 1e-4)
				p.warn(
					'priced_item_engine_price',
					`"${item.product_name}" tiene modelo de precio (${pricedSpec.model}): el valor sale de sus tramos para ${quantityNew} (mensual ${money(monthlyNew)}), no del unitario indicado. Para cambiar la tarifa edita el precio del ítem`
				);
			unitNew = unitEngine;
		}
		const delta = unifiedDelta({
			current_quantity: group.quantity ?? num(item.quantity),
			current_mrr: group.mrr,
			new_quantity: num(ref.quantity),
			new_unit_price: unitNew,
			discount_pct: pct,
		});

		if (!delta) {
			p.error(
				`${field}.quantity`,
				`"${item.product_name}" no cambia el mensual (${money(group.mrr)}): si solo cambia el detalle, edítalo como corrección`
			);
			continue;
		}
		if (delta.monthly_new <= 0) {
			p.error(`${field}.quantity`, 'El mensual nuevo debe ser mayor que 0; para quitar el producto usa item_remove');
			continue;
		}
		// Desde una cotización de upsell o downsell (traen la diferencia) el cambio no puede salir en la dirección contraria (23-11: un upsell
		// +1 quedó registrado como DOWNSELL porque el pedido no decía lo mismo que la pantalla). Se bloquea: nada se registra al revés.
		const direction = req.origin?.type === 'quote' ? quoteDirection(ctx.quote?.quote_type) : null;

		if (direction !== null && (direction > 0 ? delta.categoria === 'DOWNSELL' : delta.categoria === 'UPSELL')) {
			const mensual = `${money(group.mrr)} → ${money(delta.monthly_new)}`;

			p.block(
				'quote_direction_mismatch',
				direction > 0
					? `La cotización es de upsell, pero "${item.product_name}" quedaría con una rebaja (mensual ${mensual})`
					: `La cotización es de downsell, pero "${item.product_name}" quedaría con un aumento (mensual ${mensual})`,
				'Revisa la cantidad, el unitario (antes del descuento) y el descuento del producto: el mensual nuevo debe ir en la dirección de la cotización'
			);
		}
		// Upsell parte el día efectivo y prorratea el primer tramo. Downsell (Domi 28-10, S06879): si la factura que cubre la fecha efectiva
		// todavía es una Por Emitir editable, también parte el día efectivo y esa factura se prorratea por días (tramo actual hasta efectiva−1
		// y tramo nuevo desde efectiva, mismo cálculo de días que el upsell); si ya está emitida o la fecha es inicio de período, rige desde
		// el próximo inicio de período sin prorrateo (S3-5/S3-6). Con modelo de precio, siempre desde el próximo período.
		let start = effective;
		const groupIdsEarly = new Set(group.item_ids);
		const prorated =
			delta.categoria === 'DOWNSELL' && !pricedSpec && !p.multicurrency ? coveringPendingLine(ctx, item, groupIdsEarly, effective) : null;
		// Rebaja con fecha anterior a facturas ya emitidas (Domi 16-11, S07212). Por defecto rige desde el próximo período o bloquea (lo
		// emitido se corrige con nota de crédito). Con `issued_overcharge: compensate_next` rige desde su fecha real (contrato, MRR y devengo
		// correctos desde ese día) y lo cobrado de más se compensa en las próximas Por Emitir del mismo producto (`compensateIssuedOvercharge`).
		const issuedUntil = delta.categoria === 'DOWNSELL' && !pricedSpec ? issuedFrontierOf(ctx, item.id) : null;
		const overIssued = Boolean(issuedUntil) && effective <= issuedUntil!;
		const retroactive = overIssued && req.change.issued_overcharge === 'compensate_next';

		if (overIssued) p.extras.issued_compensation_available = true;
		if (((delta.categoria === 'DOWNSELL' && !prorated) || pricedSpec) && !retroactive) {
			// La fecha es el inicio del ítem y su primer período todavía no se emite (11-12: el ítem de una renovación, que parte ese día): el
			// cambio rige desde ahí. Con el primer período ya emitido, como siempre: desde el siguiente.
			const firstPeriodIssued = ctx.invoices
				.filter(isIssued)
				.some((invoice) =>
					invoice.lines.some(
						(line) =>
							line.contract_item_id === item.id &&
							(line.billing_period_start ?? '') <= effective &&
							(line.billing_period_end ?? '') >= effective
					)
				);
			const next =
				(effective === item.start_date && !firstPeriodIssued
					? periodStartOnOrAfter(engineShape(item), itemAnchor, effective)
					: nextPeriodStart(engineShape(item), itemAnchor, effective)) ?? effective;

			if (next !== effective)
				p.warn(
					delta.categoria === 'DOWNSELL' ? 'downsell_from_next_period' : 'priced_item_from_next_period',
					delta.categoria === 'DOWNSELL'
						? `La rebaja de "${item.product_name}" rige desde el próximo inicio de período (${next}), sin prorrateo: la factura que cubre la fecha ya está emitida`
						: `"${item.product_name}" se tarifa por período con su modelo de precio: el cambio rige desde el próximo inicio de período (${next})`
				);
			start = next;
		}
		if (prorated) {
			const headEnd = addDays(start, -1);

			p.warn(
				'downsell_prorated',
				`La rebaja de "${item.product_name}" rige desde el ${start}: el período ${prorated.line.billing_period_start} → ${prorated.line.billing_period_end} se prorratea por días (${prorated.line.billing_period_start} a ${headEnd} con ${num(group.quantity ?? num(item.quantity))}, ${start} a ${prorated.line.billing_period_end} con ${num(ref.quantity)})`
			);
		}
		const groupIds = new Set(group.item_ids);
		// Lo ya emitido del producto. En un contrato secundario la factura de origen de una unificada emitida queda Por Emitir inactiva: para
		// el UPSELL cuenta como emitida (Reutter CTR-2026-173, 30-11: sin esto el período emitido no se reconocía y la unificada emitida
		// bloqueaba el cambio, que no la toca). La rebaja conserva su frontera: lo emitido dentro de una unificada se corrige desde ella.
		const frontier = ctx.invoices
			.filter((invoice) => isIssued(invoice) || (delta.categoria === 'UPSELL' && countsAsIssuedLine(invoice)))
			.flatMap((invoice) => invoice.lines)
			.filter((line) => line.contract_item_id && groupIds.has(line.contract_item_id))
			.map((line) => line.billing_period_end ?? '')
			.sort()
			.reverse()[0];
		// Consumo registrado en alguna Por Emitir desde `from`: el cambio va como línea neta (la cantidad consumida se conserva).
		const consumptionFrom = (from: string) =>
			ctx.invoices
				.filter(isEditablePending)
				.some(
					(invoice) =>
						!isPartialBilled(invoice) &&
						invoice.lines.some(
							(line) =>
								line.contract_item_id &&
								groupIds.has(line.contract_item_id) &&
								(line.billing_period_start ?? '') >= from &&
								isConsumptionLine(line)
						)
				);

		if (frontier && start <= frontier) {
			if (delta.categoria === 'UPSELL' && !pricedSpec && ref.net_line !== true && !consumptionFrom(start)) {
				// Soporte SimpliRoute 28-10 (S06870, Carelis): el UPSELL parte el día efectivo aunque el período ya esté emitido. La
				// diferencia se factura prorrateada por días hasta el fin de lo emitido (S3-5, S3-17), en la factura del próximo ciclo o en
				// una suelta con "Cobrar ahora"; la factura emitida no se toca. Solo el DOWNSELL exige corregir lo emitido con nota de crédito.
				p.warn(
					'upsell_within_issued_period',
					`"${item.product_name}" ya está facturado hasta el ${frontier}: la diferencia del ${start} al ${frontier} se prorratea por días y ${
						(req.change.first_period_invoice ?? 'cycle') === 'immediate'
							? 'va en una factura aparte'
							: 'se suma a la factura del próximo ciclo'
					}; la factura emitida no se toca`
				);
			} else if (delta.categoria === 'UPSELL') {
				// Línea neta (consumo registrado o pedida): reescribe las Por Emitir y no tiene dónde dejar el tramo del período emitido, así que
				// el cambio rige desde el día siguiente a lo emitido (próximo inicio de período).
				const next = addDays(frontier, 1);

				p.warn(
					'upsell_net_line_from_next_period',
					`"${item.product_name}" ya está facturado hasta el ${frontier} y el cambio va como línea neta: rige desde el ${next}`
				);
				start = next;
			} else if (!retroactive) {
				p.block(
					'issued_after_effective_date',
					`"${item.product_name}" ya está facturado en firme hasta el ${frontier}`,
					overIssued
						? `Usa fecha efectiva ${addDays(frontier, 1)} o posterior y corrige lo emitido con nota de crédito, o elige compensar lo cobrado de más en las próximas facturas`
						: `Usa fecha efectiva ${addDays(frontier, 1)} o posterior; lo emitido se corrige con nota de crédito`
				);
			}
		}
		if (!item.end_date || start > item.end_date) {
			p.error(`${field}.item_id`, `"${item.product_name}" termina el ${item.end_date}: no queda período por cambiar; renuévalo primero`);
			continue;
		}
		p.assertOpenPeriod(start, `El inicio del cambio de "${item.product_name}"`);
		if (ctx.quantity_override_item_ids.some((id) => groupIds.has(id))) {
			p.warn(
				'quantity_overrides_present',
				`"${item.product_name}" tiene cantidades variables registradas: los períodos con consumo conservan su cantidad (S7-7)`
			);
		}
		// Modo compensación: lo emitido solo se mide (también dentro de una unificada emitida); las unificadas cuentan desde lo que falta emitir.
		// Igual el UPSELL dentro de un período emitido: la diferencia va prorrateada a una factura por emitir y la emitida no se toca.
		const upsellOverIssued = delta.categoria === 'UPSELL' && !!frontier && start <= frontier;

		p.assertNoUnified(groupIds, retroactive ? addDays(issuedUntil!, 1) : upsellOverIssued ? addDays(frontier!, 1) : start);
		const term = monthsCeil(start, item.end_date);
		// El mensual del ajuste sale de `unit × qty` (= ΔMRR) en UPSELL y DOWNSELL (`pricingFields`, 28-10), así que el valor es el real por
		// días: Σ facturas = TV también cuando la rebaja parte a mitad de período. En inicio de período da ΔMRR × término, como siempre.
		const coveredMonths = monthsBetween(start, item.end_date, itemAnchor);
		// Neto contra neto (23-11): 968 con 10 % y 871,20 sin descuento son el mismo unitario; solo es renegociación si cambia lo que se cobra por
		// unidad. El neto vigente es el del último ajuste que tocó el precio (29-11), no siempre el del ítem original.
		const kind = adjustmentKindOf(delta.quantity_delta, currentNetUnit(ctx.items, item, groupIds, start), unitNew * (1 - pct / 100));
		const bothAxes = kind === 'price_and_quantity';
		const duplicate = ctx.items.find((row) => row.related_item_id === item.id && row.categoria === delta.categoria && row.start_date === start);

		if (duplicate)
			p.warn(
				'possible_duplicate',
				`Ya existe un ${delta.categoria} de "${item.product_name}" que parte el ${start}: revisa que no sea un duplicado`
			);
		// Valor del ajuste (lo que suma al valor total del contrato): la diferencia entre el producto al valor nuevo y al vigente, **sin
		// redondear el mensual**. Desde el ΔMRR a 2 decimales no cuadraba con las facturas cuando el unitario tiene más decimales (Aragón:
		// 6 × 1,056 = 6,336 se guarda como 6,34; ΔMRR 0,92 × 12 = 11,04, y la factura sube 87,12 − 76,03 = 11,09).
		const vigente = currentListPrice(ctx.items, item, { quantity: group.quantity, mrr: group.mrr, item_ids: group.item_ids }, start);
		const monthlyCurrentExact = vigente.explicit ? (group.quantity ?? num(item.quantity)) * vigente.unit * (1 - vigente.pct / 100) : group.mrr;
		const monthlyNewExact = pricedSpec ? delta.monthly_new : num(ref.quantity) * unitNew * (1 - pct / 100);
		const valueMonthly = monthlyNewExact - monthlyCurrentExact;

		// Facturas: línea neta (obligatoria en downsell, opcional en upsell, S3-14) o línea propia del delta (upsell). Con consumo registrado
		// en alguna Por Emitir del ítem la línea es neta: la cantidad consumida se conserva y se tarifa al precio nuevo (nunca la base).
		// El tramo del producto que factura este ítem (`productLineAt`, 11-12). Con el producto ya renovado y todavía vigente, el grupo trae
		// también el ítem de la renovación: sus líneas (las del año siguiente) son otro tramo y las reescribe su propia pasada. Sin este
		// límite, la pasada del ítem vigente las miraba como propias (línea aparte en el aumento; líneas quitadas en la rebaja).
		const segment = productLineAt(ctx.items, item.id, start);
		const segmentEnd = (segment?.item.id === item.id ? segment.end_date : item.end_date) ?? null;
		const inScope = (line: ChangeInvoiceLineRow) =>
			Boolean(
				line.contract_item_id &&
					groupIds.has(line.contract_item_id) &&
					(line.billing_period_start ?? '') >= start &&
					(!segmentEnd || (line.billing_period_start ?? '') <= segmentEnd)
			);
		const withConsumption = ctx.invoices
			.filter(isEditablePending)
			.some((invoice) => !isPartialBilled(invoice) && invoice.lines.some((line) => inScope(line) && isConsumptionLine(line)));
		// Con modelo de precio la línea siempre es neta: las filas del ítem se re-tarifan con el motor (nunca una línea estándar del delta).
		const netLine = delta.categoria === 'DOWNSELL' || ref.net_line === true || withConsumption || Boolean(pricedSpec);

		if (withConsumption && delta.categoria !== 'DOWNSELL' && ref.net_line !== true)
			p.warn(
				'consumption_net_line',
				`"${item.product_name}" tiene consumo registrado en facturas por emitir: el cambio se aplica como línea neta al precio nuevo`
			);
		// Línea única (Domi 23-11 CTR-2026-223 para la cantidad; 29-11 Aragón CTR-2026-108 para el precio): todo aumento sobre un producto
		// del contrato —cantidad, precio o los dos; a mano, desde cotización, programado o en lote— **actualiza la línea del producto**
		// en las Por Emitir (44 → 45; 6 × 12,672 → 6 × 14,52). No entra una línea aparte por la diferencia. Solo los días que no caben en
		// una línea que se pueda reescribir (el resto de un período ya emitido o ya empezado) van como línea propia prorrateada, como
		// siempre. `net_line: false` en el pedido pide la línea aparte a propósito.
		const candidate =
			netLine || ref.net_line === false ? null : quantityUpsellMerge(ctx, item, groupIds, start, frontier, itemAnchor, segmentEnd);
		// Multimoneda con tramo previo: la línea propia del tramo se suma a una Por Emitir que valoriza por línea; va como antes.
		const merge = candidate && !(candidate.head_end && p.multicurrency) ? candidate : null;
		// Como el motor de facturas: cantidad × unitario × (1 − descuento) × meses, redondeado una vez. Desde el mensual a 2 decimales
		// (6 × 1,056 = 6,34) la línea no calzaba con cantidad × unitario (76,08 contra 76,03).
		const mergedSubtotal = (base: ChangeInvoiceLineRow) =>
			round2(num(ref.quantity) * unitNew * (1 - pct / 100) * monthsBetween(base.billing_period_start!, base.billing_period_end!, itemAnchor));
		const headValue = merge?.head_end ? round2(valueMonthly * monthsBetween(start, merge.head_end, itemAnchor)) : 0;
		// Valor del ajuste. Con línea única es **lo que suben las facturas**: el tramo previo más, por cada Por Emitir, la línea nueva menos lo
		// que llevaba el producto. Así el valor total del contrato y sus facturas se mueven lo mismo, al centavo. En el resto, el exacto.
		const adjustmentValue = merge
			? round2(
					headValue +
						merge.rows.reduce(
							(sum, row) =>
								sum + mergedSubtotal(row.base) - row.base.subtotal - row.others.reduce((total, line) => total + line.subtotal, 0),
							0
						)
				)
			: round2(valueMonthly * coveredMonths);

		productChanges.push({
			item_id: item.id,
			product_name: item.product_name,
			account: item.account,
			currency: item.currency ?? ctx.contract.contract_currency,
			categoria: delta.categoria,
			kind,
			effective_date: start,
			uses_price_model: Boolean(pricedSpec),
			before: {
				quantity: group.quantity ?? num(item.quantity),
				unit_price: pricedSpec ? null : round6(vigente.unit),
				discount_pct: pricedSpec ? 0 : round6(vigente.pct),
				net_unit_price: pricedSpec ? null : round6(vigente.unit * (1 - vigente.pct / 100)),
				mrr: round2(group.mrr),
			},
			after: {
				quantity: num(ref.quantity),
				unit_price: pricedSpec ? null : round6(unitNew),
				discount_pct: pricedSpec ? 0 : round6(pct),
				net_unit_price: pricedSpec ? null : round6(unitNew * (1 - pct / 100)),
				mrr: round2(group.mrr + delta.mrr_delta),
			},
		});
		categories.add(delta.categoria);
		subtypes.add(bothAxes ? 'RENEGOTIATION' : delta.quantity_delta !== 0 ? 'quantity' : 'price');
		// Producto ya renovado y todavía vigente (11-12, CTR-2026-193): el ítem vigente y el de su renovación son el mismo producto en dos
		// tramos. El cambio va a los dos, pero el MRR del producto se mueve una vez (el evento decía +3,90 por un aumento de +1,95).
		const continuesCounted = ctx.items.some((row) => renewedIds.has(row.id) && row.renewed_by_item_id === item.id && mrrCounted.has(row.id));

		if (!continuesCounted) mrrDelta += p.toContract(delta.mrr_delta, item.currency, item.start_date ?? start);
		mrrCounted.add(item.id);
		const newItem: NewItemRow = {
			...adjustmentMark(kind, unitNew, pct),
			key: p.newKey(),
			product_id: item.product_id,
			product_name: item.product_name ?? 'Producto',
			account: item.account,
			item_type: item.item_type,
			unit_of_measure: item.unit_of_measure,
			categoria: delta.categoria,
			quantity: delta.quantity,
			unit_price: delta.unit_price,
			annual_unit_price: round6(delta.unit_price * 12),
			price_entry_mode: 'monthly',
			discount_type: null,
			discount_value: 0,
			price: adjustmentValue,
			final_price: adjustmentValue,
			currency: item.currency ?? ctx.contract.contract_currency,
			billing_frequency: item.billing_frequency ?? 'Mensual',
			billing_method: item.billing_method ?? 'Anticipado',
			is_recurring: true,
			start_date: start,
			end_date: item.end_date,
			term_months: term,
			related_item_id: item.id,
			renews_item_id: null,
			// D-CTR-4 (spec-revenue-y-metricas §6, Domi 01-10): la baja/ajuste se registra hoy; `start_date` es la fecha efectiva. Así el CMRR anticipa la contracción desde el booking.
			booking_date: ctx.today,
			auto_renew: false,
			price_id: null,
			// Desde cotización: el ajuste queda ligado a su ítem cotizado.
			quote_item_id: quoteItem?.id ?? null,
			// El ajuste sigue el ciclo de su ítem (§9.3.9).
			billing_anchor_day: validAnchorDay(item.billing_anchor_day),
		};

		p.insertItem(newItem);
		if (netLine) {
			// Downsell prorrateado (28-10): la Por Emitir que cubre la fecha efectiva queda en dos tramos. El actual (inicio del período →
			// efectiva−1) conserva la línea base al valor vigente del grupo en proporción a sus días; el nuevo (efectiva → fin del período) entra
			// como línea neta a la cantidad y el precio nuevos, también por días, fundida en la misma factura (misma regla de días que el upsell).
			if (prorated) {
				const { invoice, line: baseLine } = prorated;
				const periodStart = baseLine.billing_period_start!;
				const periodEnd = baseLine.billing_period_end!;
				const headEnd = addDays(start, -1);
				const periodMonths = monthsBetween(periodStart, periodEnd, itemAnchor);
				const headMonths = monthsBetween(periodStart, headEnd, itemAnchor);
				const tailMonths = monthsBetween(start, periodEnd, itemAnchor);
				const ratio = periodMonths > 0 ? headMonths / periodMonths : 0;
				const groupLines = invoice.lines.filter(
					(line) => line.contract_item_id && groupIds.has(line.contract_item_id) && !isConsumptionLine(line)
				);
				const current = round2(groupLines.reduce((sum, line) => sum + line.subtotal, 0));

				// Los ajustes previos del grupo en ese período se funden en el tramo actual (una sola línea por tramo, nunca negativas hacia el ERP).
				for (const line of groupLines) if (line !== baseLine) p.deleteLine(invoice, line);
				const headSubtotal = round2(current * ratio);
				const headTax = round2((headSubtotal * invoice.tax_rate) / 100);
				const totalDays = diffDays(periodStart, periodEnd) + 1;
				const headDays = diffDays(periodStart, headEnd) + 1;
				// Unitario del tramo: el de la línea en proporción a sus días; si la línea base absorbió ajustes previos del grupo, el que deja
				// `cantidad × unitario × (1 − descuento) = subtotal`.
				const headQuantity = num(baseLine.quantity) || 1;
				const discountFactor = 1 - num(baseLine.discount_pct) / 100;
				const headUnit =
					groupLines.length === 1
						? round6(num(baseLine.unit_price) * ratio)
						: discountFactor > 0
							? round6(headSubtotal / headQuantity / discountFactor)
							: 0;
				const baseBefore = baseLine.subtotal;

				p.updateLine(
					invoice,
					baseLine,
					{
						quantity: num(baseLine.quantity),
						unit_price: headUnit,
						discount_pct: num(baseLine.discount_pct),
						subtotal: headSubtotal,
						tax_amount: headTax,
						total: round2(headSubtotal + headTax),
						billing_period_end: headEnd,
						// Glosa con el período real del tramo (02-11): nada de "Periodo 01/11 a 30/11 (hasta 07-11)".
						description: lineGlosa(ctx.contract, item, {
							start: periodStart,
							end: headEnd,
							quantity: num(baseLine.quantity),
							unit_price: headUnit,
							amount: headSubtotal,
						}),
					},
					'tramo actual prorrateado por días'
				);
				// `updateLine` no mueve el neto de la PE (lo recalcula el cierre de encabezados); la fusión del tramo nuevo sí parte de él.
				invoice.subtotal = round2(invoice.subtotal - baseBefore + headSubtotal);
				const tailSubtotal = round2(delta.monthly_new * tailMonths);
				const tailTax = round2((tailSubtotal * invoice.tax_rate) / 100);
				const tailLine: PreviewLine = {
					item_key: item.id,
					product_name: item.product_name ?? 'Producto',
					description: lineGlosa(ctx.contract, item, {
						start,
						end: periodEnd,
						quantity: num(ref.quantity),
						unit_price: round6(unitNew * tailMonths),
						amount: tailSubtotal,
					}),
					quantity: num(ref.quantity),
					unit_price: round6(unitNew * tailMonths),
					discount_pct: round6(pct),
					subtotal: tailSubtotal,
					tax_amount: tailTax,
					total: round2(tailSubtotal + tailTax),
					billing_period_start: start,
					billing_period_end: periodEnd,
					quantity_source: 'fixed',
					prorated: true,
					prorated_days: totalDays - headDays,
				};

				p.mergePricedLines(
					invoice,
					{
						issue_date: invoice.issue_date ?? start,
						due_date: invoice.due_date ?? invoice.issue_date ?? start,
						billing_period_start: start,
						billing_period_end: periodEnd,
						document_type: (invoice.document_type ?? 'FACTURA') as PreviewInvoice['document_type'],
						export_type: (invoice.export_type ?? 0) as 0 | 1,
						currency: item.currency ?? ctx.contract.contract_currency,
						fx: null,
						tax_rate: invoice.tax_rate,
						lines: [tailLine],
						subtotal: tailSubtotal,
						tax: tailTax,
						total: round2(tailSubtotal + tailTax),
					},
					'tramo nuevo prorrateado por días'
				);
			}
			// Consumos registrados del ítem en las Por Emitir del cambio: con modelo de precio se re-tarifan por período con su cantidad
			// (una fila por tramo en `per_tier`; nunca una sola fila con el total).
			const recorded = pricedSpec ? recordedConsumption(ctx, item.id, start) : [];
			const pricedPeriods = pricedSpec ? pricedItemInvoicesByPeriod(p, item, pricedSpec, num(ref.quantity), pct, recorded) : null;

			for (const invoice of ctx.invoices.filter(isEditablePending)) {
				const groupLines = invoice.lines.filter(inScope);

				if (!groupLines.length || p.skipPartial(invoice)) continue;
				const baseLine = groupLines.find((line) => line.contract_item_id === item.id);
				const ownLines = groupLines.filter((line) => line.contract_item_id === item.id);

				// Modelo de precio: se quitan TODAS las filas del grupo en el período (las del ítem, una o varias por tramo, y las de sus
				// ajustes) y entran las del motor con su desglose (nunca se aplanan): a la cantidad nueva, o a la registrada si el período
				// tiene consumo (la fila de consumo se reescribe por tramo, como al registrar el consumo; la factura sigue siendo la misma).
				if (pricedPeriods && ownLines.length) {
					const manual = groupLines.find((line) => line.quantity_source === 'manual');

					if (manual) {
						p.deleteLine(invoice, manual); // no la quita: deja el aviso manual_edit_kept
						continue;
					}
					const periods = [...new Set(ownLines.map((line) => line.billing_period_start ?? ''))].filter((period) =>
						pricedPeriods.has(period)
					);

					if (!periods.length) continue;
					for (const line of groupLines) p.deleteLine(invoice, line);
					for (const period of periods) {
						const priced = pricedPeriods.get(period)!;
						const kept = recorded.find((entry) => entry.period_start === period);

						if (kept)
							p.warn(
								'consumption_quantity_kept',
								`La factura ${invoice.invoice_number ?? invoice.issue_date ?? invoice.id} conserva el consumo registrado de "${item.product_name}" (${kept.quantity}) y se recalcula por tramo con su modelo de precio`
							);
						p.mergePricedLines(invoice, priced, 'filas del ítem re-tarifadas con su modelo de precio');
					}
					continue;
				}

				for (const line of groupLines) {
					if (line === baseLine) continue;
					// Una línea con consumo registrado no se quita (su `consumption_entries.invoice_id` la apunta).
					if (isConsumptionLine(line)) continue;
					p.deleteLine(invoice, line);
				}
				if (baseLine && isConsumptionLine(baseLine)) {
					const months = monthsBetween(baseLine.billing_period_start!, baseLine.billing_period_end!, itemAnchor);
					const priced = repriceConsumptionLine(baseLine, item, pct, round6(unitNew * months));
					const tax = round2((priced.subtotal * invoice.tax_rate) / 100);

					p.warn(
						'consumption_quantity_kept',
						`La factura ${invoice.invoice_number ?? invoice.issue_date ?? invoice.id} conserva el consumo registrado de "${item.product_name}" (${priced.quantity}) y se recalcula al precio nuevo`
					);
					p.updateLine(
						invoice,
						baseLine,
						{
							quantity: priced.quantity,
							unit_price: priced.effective_unit_price,
							discount_pct: round6(pct),
							subtotal: priced.subtotal,
							tax_amount: tax,
							total: round2(priced.subtotal + tax),
							pricing_breakdown: priced.breakdown,
							quantity_source: priced.quantity_source,
						},
						'consumo registrado al valor nuevo'
					);
				} else if (baseLine) {
					const months = monthsBetween(baseLine.billing_period_start!, baseLine.billing_period_end!, itemAnchor);
					const subtotal = round2(delta.monthly_new * months);
					const tax = round2((subtotal * invoice.tax_rate) / 100);

					p.updateLine(
						invoice,
						baseLine,
						{
							quantity: num(ref.quantity),
							unit_price: round6(unitNew * months),
							discount_pct: round6(pct),
							subtotal,
							tax_amount: tax,
							total: round2(subtotal + tax),
						},
						'línea neta al valor nuevo'
					);
				}
			}
		} else {
			// Las líneas propias del ajuste (el tramo previo, o todas si no hay línea única) llevan el texto de la línea del producto.
			const glosaBase = glosaBaseOf(ctx, item.id);

			if (glosaBase) p.glosaBases.set(newItem.key, glosaBase);
			if (!merge) newItems.push(newItem);
			else {
				if (merge.head_end) {
					// Tramo previo a las líneas actualizadas: solo él se genera como línea propia (próximo ciclo o "Cobrar ahora"). En "próxima
					// factura" va a la primera Por Emitir cuya línea actualiza este cambio, aunque su fecha de emisión ya haya pasado o esté
					// reprogramada a otro mes (Reutter 30-11: quedaba en una factura suelta con fecha pasada, fuera de la unificada).
					const [next] = [...merge.rows].sort((a, b) =>
						(a.base.billing_period_start ?? '').localeCompare(b.base.billing_period_start ?? '')
					);

					if ((req.change.first_period_invoice ?? 'cycle') === 'cycle') p.cycleTargets.set(newItem.key, next.invoice.id);
					newItems.push({
						...newItem,
						end_date: merge.head_end,
						term_months: monthsCeil(start, merge.head_end),
						price: headValue,
						final_price: headValue,
					});
				}
				for (const { invoice, base, others } of merge.rows) {
					for (const line of others) p.deleteLine(invoice, line);
					const months = monthsBetween(base.billing_period_start!, base.billing_period_end!, itemAnchor);
					const subtotal = mergedSubtotal(base);
					const tax = round2((subtotal * invoice.tax_rate) / 100);
					const before = base.subtotal;

					p.updateLine(
						invoice,
						base,
						{
							quantity: num(ref.quantity),
							unit_price: round6(unitNew * months),
							discount_pct: round6(pct),
							subtotal,
							tax_amount: tax,
							total: round2(subtotal + tax),
						},
						kind === 'quantity' ? 'cantidad actualizada en la línea del producto' : 'línea del producto al valor nuevo'
					);
					// `updateLine` no mueve el neto de la PE (lo recalcula el cierre de encabezados); la línea del tramo previo que se le suma
					// después sí parte de él.
					if (!p.multicurrency) invoice.subtotal = round2(invoice.subtotal - before + subtotal);
				}
			}
		}
		if (retroactive)
			retroactiveDownsells.push({
				item,
				groupIds,
				start,
				monthly_delta: delta.mrr_delta,
				// Baja la cantidad al mismo precio → se compensa en cantidad; si el precio también cambia, en precio unitario.
				quantity_delta: delta.quantity_delta !== 0 && !bothAxes ? -delta.quantity_delta : 0,
				anchor: itemAnchor,
			});
	}
	const compensations = retroactiveDownsells
		.map((entry) => compensateIssuedOvercharge(p, entry))
		.filter((entry): entry is IssuedCompensationPreview => Boolean(entry));

	if (compensations.length) p.extras.issued_compensation = compensations;
	if (productChanges.length) p.extras.product_changes = productChanges;
	p.addGeneratedInvoices(newItems, req.change.first_period_invoice ?? 'cycle');
	p.closeHeaders(reterms.length ? 'Cambio de frecuencia o plazo' : 'Cambio de precio o cantidad');
	p.mrrDelta = round2(mrrDelta);
	recordPactApplication(p);
	const priced = [...categories].filter((category) => category !== 'RENEWAL');
	const type = !priced.length ? 'RENEWAL' : priced.every((category) => category === 'DOWNSELL') ? 'DOWNSELL' : 'UPSELL';
	const pactKind = options.scheduled_change?.kind;
	const subtype = subtypes.has('RENEGOTIATION')
		? 'RENEGOTIATION'
		: pactKind === 'index'
			? 'index'
			: pactKind === 'percent_uplift' || pactKind === 'new_unit_price'
				? 'price_step'
				: ([...subtypes][0] ?? null);
	const names = refs
		.map((ref) => ctx.items.find((item) => item.id === ref.item_id)?.product_name)
		.filter(Boolean)
		.join(', ');

	return p.finish({
		type,
		subtype,
		title: reterms.length
			? 'Cambio de frecuencia o plazo (renegociación)'
			: type === 'DOWNSELL'
				? 'Reducción de precio o cantidad (downsell)'
				: 'Aumento de precio o cantidad (upsell)',
		description: reterms.length
			? `Se renegoció ${names}: ${reterms
					.map(
						(entry) =>
							`${entry.frequency_before ?? '—'} → ${entry.frequency_after}, ${entry.term_before ?? '—'} → ${entry.term_after} meses desde el ${entry.cut}`
					)
					.join('; ')}${mrrDelta ? ` · MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)}` : ''}`
			: `Se ${type === 'DOWNSELL' ? 'redujo' : 'aumentó'} ${names}: MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)}${compensationSentence(compensations)}`,
		amount_delta: round2(mrrDelta),
		items_affected: refs.map((ref) => String(ref.item_id ?? '')).filter(Boolean),
		metadata: {
			first_period_invoice: req.change.first_period_invoice ?? 'cycle',
			...(compensations.length ? { issued_overcharge: 'compensate_next', issued_compensation: compensations } : {}),
			...(reterms.length
				? {
						reterm:
							reterms.length === 1
								? {
										frequency_before: reterms[0].frequency_before,
										frequency_after: reterms[0].frequency_after,
										term_before: reterms[0].term_before,
										term_after: reterms[0].term_after,
										cut: reterms[0].cut,
									}
								: reterms,
					}
				: {}),
			quote_items: refs.map((ref) => ref.quote_item_id).filter(Boolean),
		},
	});
}

/** Modelos que acepta `price_model_change` (los de la etapa 1 de Pricing v2). */
export const PRICE_MODEL_CHANGE_CODES = {
	same_model: 'price_model_unchanged',
	corrections_on_fixed: 'quantity_corrections_after_cut',
	update_changes_model: 'price_update_changes_model',
} as const;

/**
 * "Actualizar el precio" (`price_update: true`, F23, Domi 30-12): el mismo modelo con valores nuevos. Error si el pedido cambia el modelo, el
 * tipo de cantidad o la métrica (eso es "Cambiar el modelo de precio") o si el producto no tiene modelo de precio.
 */
function priceUpdateMismatch(item: ChangeItemRow, current: PriceSpec | null, next: PriceSpec | null): string | null {
	if (!next) return null;
	if (!current) return `"${item.product_name}" no tiene modelo de precio: su precio se cambia con "Cambió el precio" del producto`;
	if (
		current.model !== next.model ||
		current.quantity_type !== next.quantity_type ||
		(current.billable_metric_id ?? null) !== (next.billable_metric_id ?? null)
	)
		return `Actualizar el precio conserva el modelo de "${item.product_name}" (${priceModelName(current.model, current.quantity_type)}): para cambiarlo usa "Cambiar el modelo de precio"`;

	return null;
}

/** Cantidades escritas a mano que "Actualizar el precio" conserva: por período, en las Por Emitir editables del producto desde `from`. */
function manualQuantities(ctx: ChangeContext, itemId: string, from: string): Map<string, number> {
	const kept = new Map<string, number>();

	for (const invoice of ctx.invoices.filter(isEditablePending)) {
		if (isPartialBilled(invoice)) continue;
		for (const line of invoice.lines) {
			const period = line.billing_period_start ?? '';

			if (line.contract_item_id !== itemId || line.quantity_source !== 'manual' || !period || period < from) continue;
			kept.set(period, round6((kept.get(period) ?? 0) + num(line.quantity)));
		}
	}

	return kept;
}

/** Consumo del producto que continúa: el registrado más la cantidad escrita a mano de cada período sin consumo (solo para tarifar). */
const withManualQuantities = (recorded: ConsumptionInput[], manual: Map<string, number>): ConsumptionInput[] => [
	...recorded,
	...[...manual]
		.filter(([period]) => !recorded.some((entry) => String(entry.period_start).slice(0, 10) === period))
		.map(([period, quantity]) => ({ period_start: period, quantity, amount_override: null, unit_price: null, apply_item_discount: true })),
];

/** Las líneas que el generador rehízo con una cantidad escrita a mano siguen marcadas como editadas a mano. */
function keepManualSource(p: Planner, key: string, manual: Map<string, number>) {
	if (!manual.size) return;
	for (const op of p.ops) {
		if (op.kind !== 'create_invoices') continue;
		for (const invoice of op.invoices)
			for (const line of invoice.lines) {
				if (line.item_key !== key || !manual.has(line.billing_period_start)) continue;
				// `manual` no es un origen del motor (lo escribe el editor de facturas): la fila se guarda con él, como estaba antes del cambio.
				(line as { quantity_source?: string }).quantity_source = 'manual';
			}
	}
}

/** Avisos de "Actualizar el precio" sobre lo que conserva: cantidades a mano y consumos con unitario o monto propio del período. */
function warnKeptOnUpdate(p: Planner, name: string, manual: Map<string, number>, recorded: ConsumptionInput[]) {
	if (manual.size)
		p.warn(
			'manual_quantity_kept',
			`Las líneas de "${name}" editadas a mano (${[...manual.keys()].sort().join(', ')}) conservan su cantidad y se tarifan con el precio nuevo`
		);
	const own = recorded.filter(
		(entry) =>
			(entry.unit_price !== null && entry.unit_price !== undefined) || (entry.amount_override !== null && entry.amount_override !== undefined)
	);

	if (own.length)
		p.warn(
			'consumption_own_price_kept',
			`El consumo de "${name}" de ${own
				.map((entry) => String(entry.period_start).slice(0, 10))
				.join(', ')} tiene un unitario o monto propio del período: se conserva. Para aplicar el precio nuevo, corrige ese consumo`
		);
}

/**
 * `price_model_change` (Domi 05-10, spec-modificaciones-contrato-v2 §9.3.11): cambiar el modelo de precio de UN ítem recurrente vigente
 * (estándar ↔ tramos / volumen / paquete / asiento; cantidad fija ↔ por consumo con métrica; gratis, mínimo, tope, `invoice_line_mode`).
 * Mismo patrón que el cambio de frecuencia (§9.3.7): el ítem (y sus ajustes vivos) se corta el día antes del **próximo inicio de período
 * desde la fecha efectiva** y nace un **RENEWAL** que lo continúa con un precio propio del contrato nuevo (`version` + 1,
 * `supersedes_price_id` = el anterior); los períodos ya facturados y los anteriores al corte siguen con el modelo anterior (el ítem
 * original conserva su precio). Las Por Emitir desde el corte se regeneran con el modelo nuevo y con el consumo registrado de cada
 * período (que pasa al RENEWAL: `move_consumption`); un período emitido después del corte bloquea (`issued_after_effective_date`).
 * **MRR** = el nuevo monto base del plan: el modelo nuevo tarifado a la **cantidad base** (`quantity` del pedido o la del ítem) y
 * mensualizado (`pricedMonthlyEquivalent`), con el descuento % del ítem; con tramos es el precio de esa cantidad por tramos. El delta va
 * en el mismo RENEWAL (`renewal_base_unit_price`: el RSM separa el delta como UPSELL / DOWNSELL, `apply_renewal_price_split`). El
 * devengo sigue lo facturado en los períodos con consumo (regla D2-c del rebuild).
 *
 * **Solo el modo de cobro** (Stanhome 10-11): `{ item_id, billing_method }` sin `price` (o con el mismo modelo) cambia Anticipado ↔ Vencido
 * con el mismo corte y la misma regeneración; el RENEWAL conserva precio, descuento y fila de `prices` (`reuse_price`), el MRR no cambia
 * (evento RENEWAL subtipo `billing_method`, título "Cambio de modo de cobro"). Anticipado → Vencido: el período ya cobrado por adelantado
 * no se repite y el que comienza en el corte sale al cerrarlo (aviso `billing_method_to_arrears`). Vencido → Anticipado: el día del corte
 * salen dos facturas, la del período vencido y la del que comienza (aviso `two_invoices_in_transition`). Por Emitir con borrador en el ERP:
 * el mismo aviso que cualquier cambio (`closeInvoiceWarnings`).
 */
export function planPriceModelChange(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const updateRef = ((req.change.items ?? []) as Array<Record<string, unknown>>)[0];

	// "Actualizar el precio" desde el primer período del producto: no hay nada antes que cortar, el producto se reescribe en su lugar.
	if (updateRef?.price_update === true) {
		const target = ctx.items.find((row) => row.id === String(updateRef.item_id ?? ''));

		if (target?.start_date && req.effective_date <= target.start_date) return planPriceModelCorrection(ctx, req);
	}
	const p = new Planner(ctx, req, 'price_model_change');
	const refs = (req.change.items ?? []) as Array<Record<string, unknown>>;
	const field = 'change.items.0';
	const ref = refs[0] ?? {};
	// "Actualizar el precio" (F23): mismo modelo con valores nuevos; también sobre un producto ya renovado y conservando cantidades a mano.
	const priceUpdate = ref.price_update === true;
	const contractAnchor = anchorDayOf(ctx.contract, ctx.items);
	let mrrDelta = 0;
	let engineItem: NewItemRow | null = null;
	let summary: Record<string, unknown> = {};
	let keptManual: { key: string; periods: Map<string, number> } | null = null;

	p.assertState();
	if (req.origin?.type && req.origin.type !== 'manual') p.error('origin.type', 'El cambio de modelo de precio se registra a mano');
	if (refs.length !== 1) p.error('change.items', 'Cambia el modelo de precio de un ítem a la vez');
	const item = p.findItem(String(ref.item_id ?? ''), `${field}.item_id`);
	const priceDto = (ref.price ?? null) as PriceSpec | null;
	const specDto = priceDto && typeof priceDto === 'object' ? normalizePriceSpec(priceDto) : null;
	// Modo de cobro del ítem que continúa (07-10, caso Ninja): pasar a consumo exige Vencido y el ítem vigente puede venir Anticipado.
	const requestedMethod = ref.billing_method === undefined || ref.billing_method === null ? null : String(ref.billing_method);
	const methodValid = requestedMethod === null || (BILLING_METHODS as readonly string[]).includes(requestedMethod);
	const billingMethod = methodValid ? (requestedMethod ?? item?.billing_method ?? 'Anticipado') : (item?.billing_method ?? 'Anticipado');
	const methodBefore = item?.billing_method ?? 'Anticipado';
	const current = item ? priceSpecFromRow(item.raw) : null;
	const sameSpec = (spec: PriceSpec | null) => Boolean(current && spec && JSON.stringify(normalizePriceSpec(current)) === JSON.stringify(spec));
	// Solo cambia el modo de cobro (Stanhome 10-11): sin `price` (o con el mismo modelo que ya tiene) y otro modo de cobro. El ítem que
	// continúa conserva el precio, el descuento y la fila de `prices`; solo cambia cuándo sale la factura de cada período.
	const methodOnly = Boolean(item) && methodValid && billingMethod !== methodBefore && (!specDto || sameSpec(specDto));

	if (!specDto && !methodOnly) {
		if (item && requestedMethod !== null && methodValid)
			p.error(`${field}.billing_method`, `"${item.product_name}" ya se cobra ${methodBefore.toLowerCase()}: elige el otro modo de cobro`);
		else p.error(`${field}.price`, 'Indica el modelo de precio nuevo');
	}
	const spec = specDto ?? (methodOnly ? current : null);
	let valid = Boolean(specDto) || methodOnly;

	for (const error of specDto ? validatePriceSpec(specDto) : []) {
		p.error(`${field}.price.${error.field}`, error.message);
		valid = false;
	}
	if (!methodValid) {
		p.error(`${field}.billing_method`, 'Modo de cobro inválido: Anticipado o Vencido');
		valid = false;
	}
	if (priceUpdate && item) {
		const mismatch = priceUpdateMismatch(item, current, specDto);

		if (mismatch) {
			p.error(`${field}.price.model`, mismatch, PRICE_MODEL_CHANGE_CODES.update_changes_model);
			valid = false;
		}
		if (requestedMethod !== null && methodValid && requestedMethod !== methodBefore) {
			p.error(`${field}.billing_method`, 'Actualizar el precio no cambia el modo de cobro: usa "Cambió cuándo se factura"');
			valid = false;
		}
	}

	if (item && spec && valid) {
		if (isMetered(spec)) {
			const metricId = spec.billable_metric_id ?? null;
			const status = metricId ? ctx.billable_metrics?.get(metricId) : undefined;

			// La métrica se valida con un modelo nuevo; con solo el modo de cobro, el ítem ya la tiene y no cambia.
			if (!methodOnly && !metricId) p.error(`${field}.price.billable_metric_id`, 'Elige la métrica que se mide');
			else if (!methodOnly && !status) p.error(`${field}.price.billable_metric_id`, 'La métrica facturable no existe en el holding');
			else if (!methodOnly && status !== 'active') p.error(`${field}.price.billable_metric_id`, 'La métrica facturable está archivada');
			if (billingMethod === 'Anticipado' && spec.model !== 'seat') p.error(`${field}.billing_method`, METERED_ADVANCE_MESSAGE);
		}
		if (item.is_recurring === false || !item.start_date)
			p.error(`${field}.item_id`, `"${item.product_name}" no es recurrente o no tiene inicio: su precio se corrige como dato del ítem`);
	}

	if (item && specDto && !methodOnly && sameSpec(specDto))
		p.error(
			`${field}.price`,
			priceUpdate
				? `"${item.product_name}" ya tiene esos valores: cambia al menos uno`
				: `"${item.product_name}" ya tiene ese modelo de precio`,
			PRICE_MODEL_CHANGE_CODES.same_model
		);

	if (item && (spec || methodOnly) && valid && item.is_recurring !== false && item.start_date && p.assertRemovable(item, priceUpdate)) {
		const anchor = anchorOfItem(item, contractAnchor);
		const cut = nextPeriodStart(engineShape(item), anchor, p.effective);
		// Producto ya renovado (solo "Actualizar el precio"): el precio nuevo rige en los períodos que le quedan; la renovación sigue igual.
		const successor = item.renewed_by_item_id ? (ctx.items.find((row) => row.id === item.renewed_by_item_id) ?? null) : null;

		if (item.renewed_by_item_id && (!successor || !item.end_date || successor.start_date !== addDays(item.end_date, 1)))
			p.block(
				'item_already_renewed',
				`"${item.product_name}" ya fue renovado y su renovación no parte al día siguiente de su fin: el precio se actualiza en el producto de la renovación`
			);

		if (!cut || !item.end_date || cut > item.end_date) {
			p.error(`${field}.item_id`, `"${item.product_name}" no tiene un próximo período antes de su fin (${item.end_date}): renuévalo primero`);
		} else {
			if (cut !== p.effective)
				p.warn(
					'price_model_from_next_period',
					methodOnly
						? `El cobro ${billingMethod.toLowerCase()} de "${item.product_name}" rige desde el próximo inicio de período (${cut}): el período en curso sigue ${methodBefore.toLowerCase()}`
						: `El modelo nuevo de "${item.product_name}" rige desde el próximo inicio de período (${cut}): el período en curso sigue con el anterior`
				);
			p.assertOpenPeriod(cut, `El corte de "${item.product_name}"`);
			const group = buildItemGroups(ctx.items, addDays(cut, -1)).find((row) => row.item_ids.includes(item.id));
			const children = ctx.items.filter(
				(row) =>
					row.related_item_id === item.id &&
					DELTA_CATEGORIES.has(row.categoria ?? '') &&
					!row.churn_date &&
					!row.renewed_by_item_id &&
					(row.end_date ?? '9999-12-31') >= cut &&
					(row.start_date ?? '') < cut
			);
			const cutIds = new Set([item.id, ...children.map((child) => child.id)]);
			const frontier = ctx.invoices
				.filter(isIssued)
				.flatMap((invoice) => invoice.lines)
				.filter((line) => line.contract_item_id && cutIds.has(line.contract_item_id) && (line.billing_period_end ?? '') >= cut)
				.map((line) => line.billing_period_end ?? '')
				.sort()
				.reverse()[0];

			if (frontier)
				p.block(
					'issued_after_effective_date',
					`"${item.product_name}" ya está facturado en firme hasta el ${frontier}: el modelo nuevo (desde el ${cut}) caería en un período emitido`,
					`Usa fecha efectiva ${addDays(frontier, 1)} o posterior; lo emitido se corrige con nota de crédito`
				);
			p.assertNoUnified(cutIds, cut);
			const recorded = recordedConsumption(ctx, item.id, cut);

			if (recorded.length && !(spec && isMetered(spec)))
				p.block(
					PRICE_MODEL_CHANGE_CODES.corrections_on_fixed,
					`"${item.product_name}" tiene consumos registrados desde el ${cut} (${recorded.map((entry) => entry.period_start).join(', ')}) y ${
						methodOnly ? 'es' : 'el modelo nuevo es'
					} de cantidad fija`,
					methodOnly
						? 'Usa como fecha efectiva el período siguiente a la última corrección'
						: 'Elige cantidad por consumo, o usa como fecha efectiva el período siguiente a la última corrección'
				);
			// "Actualizar el precio" de un producto por consumo: la cantidad escrita a mano de cada período se conserva y se tarifa con el
			// precio nuevo (decisión de Domi 30-12). En los demás casos la línea a mano se reemplaza, con su aviso.
			const manualKept = priceUpdate && spec && isMetered(spec) ? manualQuantities(ctx, item.id, cut) : new Map<string, number>();

			if (priceUpdate) warnKeptOnUpdate(p, item.product_name ?? 'Producto', manualKept, recorded);
			if (
				ctx.invoices.some(
					(invoice) =>
						isEditablePending(invoice) &&
						invoice.lines.some(
							(line) =>
								line.contract_item_id &&
								cutIds.has(line.contract_item_id) &&
								(line.billing_period_start ?? '') >= cut &&
								line.quantity_source === 'manual' &&
								!(line.contract_item_id === item.id && manualKept.has(line.billing_period_start ?? ''))
						)
				)
			)
				p.warn(
					'manual_edit_replaced',
					`Hay líneas de "${item.product_name}" editadas a mano desde el ${cut}: se reemplazan por las del modelo nuevo`
				);
			// Solo el modo de cobro: la cantidad y el descuento del ítem tal cual (el pedido no los cambia).
			const quantity =
				!methodOnly && ref.quantity !== undefined && ref.quantity !== null ? num(ref.quantity) : (group?.quantity ?? num(item.quantity));
			const pct =
				!methodOnly && ref.discount_value !== undefined && ref.discount_value !== null
					? num(ref.discount_value)
					: item.discount_type === 'Porcentaje'
						? num(item.discount_value)
						: 0;

			if (!methodOnly && item.discount_type === 'Monto fijo' && num(item.discount_value) > 0)
				p.warn(
					'fixed_discount_dropped',
					`El descuento en monto fijo de "${item.product_name}" no aplica a un modelo de precio: el modelo nuevo se tarifa sin él`
				);
			const frequency = (item.billing_frequency ?? 'Mensual') as BillingFrequency;
			const term = monthsCeil(cut, item.end_date);
			const oldMonthly = round2(group?.mrr ?? itemMonthly(item));
			// Solo el modo de cobro: mismo mensual (sin delta de MRR) y mismo unitario; con modelo nuevo, el modelo a la cantidad base.
			const monthlyNew = methodOnly
				? oldMonthly
				: round2(pricedMonthlyEquivalent(spec!, { quantity, billing_frequency: frequency, is_recurring: true, term_months: term }, pct));

			if (quantity <= 0) p.error(`${field}.quantity`, 'La cantidad base debe ser mayor que 0');
			const unit = methodOnly
				? num(item.unit_price ?? num(item.annual_unit_price) / 12)
				: quantity > 0 && pct < 100
					? round6(monthlyNew / (quantity * (1 - pct / 100)))
					: 0;
			const origQuantity = num(item.quantity) > 0 ? num(item.quantity) : 1;
			const oldTermMonths = num(item.term_months);
			const key = p.newKey();
			const renewalRow: NewItemRow = {
				key,
				product_id: item.product_id,
				product_name: item.product_name ?? 'Producto',
				account: item.account,
				item_type: item.item_type,
				unit_of_measure: item.unit_of_measure,
				categoria: 'RENEWAL',
				quantity,
				unit_price: methodOnly && item.price_entry_mode === 'annual' ? null : unit,
				annual_unit_price:
					methodOnly && item.annual_unit_price !== null && item.annual_unit_price !== undefined
						? num(item.annual_unit_price)
						: round6(unit * 12),
				price_entry_mode: methodOnly && item.price_entry_mode === 'annual' ? 'annual' : 'monthly',
				discount_type: methodOnly ? (item.discount_type ?? null) : pct > 0 ? 'Porcentaje' : null,
				discount_value: methodOnly ? num(item.discount_value) : pct,
				price: methodOnly && oldTermMonths > 0 ? round2((num(item.price) * term) / oldTermMonths) : round2(unit * quantity * term),
				final_price: round2(monthlyNew * term),
				currency: item.currency ?? ctx.contract.contract_currency,
				billing_frequency: frequency,
				billing_method: billingMethod,
				is_recurring: true,
				start_date: cut,
				end_date: item.end_date,
				term_months: term,
				related_item_id: null,
				renews_item_id: item.id,
				booking_date: ctx.today,
				auto_renew: item.auto_renew,
				// Solo el modo de cobro: el mismo precio (misma fila de `prices`); con modelo nuevo, una versión siguiente.
				price_id: methodOnly ? item.price_id : null,
				quote_item_id: null,
				billing_anchor_day: validAnchorDay(item.billing_anchor_day),
				price_spec: spec,
				reuse_price: methodOnly,
				price_name: typeof item.raw.price_name === 'string' && item.raw.price_name ? item.raw.price_name : null,
				price_version: methodOnly ? null : item.price_id ? num(item.raw.price_version ?? 1) + 1 : 1,
				supersedes_price_id: methodOnly ? null : (item.price_id ?? null),
				renewal_base_unit_price: !methodOnly && Math.abs(monthlyNew - oldMonthly) >= 0.01 ? round6(oldMonthly / origQuantity) : null,
				consumption: withManualQuantities(recorded, manualKept),
			};

			if (methodOnly) {
				const previousEnd = addDays(cut, -1);
				const linesOf = (invoice: ChangeInvoiceRow) =>
					invoice.lines.filter(
						(line) => line.contract_item_id && cutIds.has(line.contract_item_id) && line.billing_period_end === previousEnd
					);
				const previousIssued = ctx.invoices.filter(isIssued).some((invoice) => linesOf(invoice).length > 0);
				const previousPending = ctx.invoices.filter(isEditablePending).flatMap(linesOf)[0] ?? null;

				if (billingMethod === 'Vencido') {
					// a) Anticipado → Vencido: el período ya cobrado por adelantado no se repite; el que comienza en el corte sale al cerrarlo.
					const firstIssue = nextPeriodStart(engineShape(item), anchor, addDays(cut, 1)) ?? addDays(item.end_date, 1);

					p.warn(
						'billing_method_to_arrears',
						`"${item.product_name}" pasa a cobro vencido: el período que comienza el ${cut} se factura al cerrarlo (${firstIssue})${
							previousIssued ? '; el período ya facturado por adelantado no se repite' : ''
						}`
					);
				} else if (previousPending) {
					// b) Vencido → Anticipado: el día del corte salen dos facturas, la del período vencido y la del que comienza.
					p.warn(
						'two_invoices_in_transition',
						`"${item.product_name}" pasa a cobro anticipado desde el ${cut}: ese día salen dos facturas, la del período vencido (${
							previousPending.billing_period_start ?? '…'
						} a ${previousEnd}) y la del período que comienza`
					);
				}
			}

			p.insertItem(renewalRow);
			if (successor) {
				// La renovación ya creada pasa a renovar el tramo nuevo y su delta de precio se mide contra él: sin esto, el alza se contaría
				// dos veces (al partir el tramo y otra vez al partir la renovación).
				const successorMonthly = round2(itemMonthly(successor));
				const inserted = p.itemsAfter.find((row) => row.id === key);
				const next = p.itemsAfter.find((row) => row.id === successor.id);

				p.ops.push({
					kind: 'set_renewal_base',
					item_id: successor.id,
					renews_key: key,
					renewal_base_unit_price: Math.abs(successorMonthly - monthlyNew) >= 0.01 && quantity > 0 ? round6(monthlyNew / quantity) : null,
				});
				if (inserted) inserted.renewed_by_item_id = successor.id;
				if (next) next.renews_item_id = key;
				p.warn(
					'renewal_kept',
					`"${item.product_name}" ya tiene su renovación desde el ${successor.start_date}: el precio nuevo rige hasta el ${item.end_date} y la renovación sigue con sus valores`
				);
			}
			// El original y sus ajustes vivos terminan el día antes del corte (mismo mensual: valor = mensual × meses que quedan).
			for (const row of [item, ...children]) {
				const start = row.start_date ?? cut;
				const termBefore = monthsCeil(start, addDays(cut, -1));
				const finalAfter = round2(itemMonthly(row) * termBefore);
				const oldTerm = num(row.term_months);

				p.ops.push({
					kind: 'update_item',
					item_id: row.id,
					set: {
						end_date: addDays(cut, -1),
						term_months: termBefore,
						final_price: finalAfter,
						price: oldTerm > 0 ? round2((num(row.price) * termBefore) / oldTerm) : finalAfter,
						renewed_by_key: key,
					},
				});
				const after = p.itemsAfter.find((entry) => entry.id === row.id)!;

				after.end_date = addDays(cut, -1);
				after.term_months = termBefore;
				after.final_price = finalAfter;
				after.renewed_by_item_id = key;
				p.adjusted.push({ ...previewOf(after), renews_item_id: null });
			}
			if (children.length)
				p.warn(
					'adjustments_absorbed',
					`"${item.product_name}" tiene ${children.length} ajuste(s) vigentes: terminan con el corte y el modelo nuevo los reemplaza`
				);
			// Por Emitir del original (y sus ajustes) desde el corte: se quitan sus líneas; el generador crea las del modelo nuevo. También las
			// editadas a mano (§9.3.11, aviso `manual_edit_replaced`): dejarlas cobraba el período dos veces (F22, Ransa Ecuador 21-12). Con el
			// mismo modo de cobro, cada período vuelve a la factura que ya lo cobraba; con otro modo, las fechas siguen al modo nuevo.
			const sameMethod = billingMethod === methodBefore;

			p.forceManual = true;
			for (const invoice of ctx.invoices.filter(isEditablePending)) {
				const lines = invoice.lines.filter(
					(line) => line.contract_item_id && cutIds.has(line.contract_item_id) && (line.billing_period_start ?? '') >= cut
				);

				if (!lines.length || p.skipPartial(invoice)) continue;
				for (const line of lines) {
					if (sameMethod) p.keepPeriodInvoice(key, invoice, line);
					p.deleteLine(invoice, line);
				}
			}
			p.forceManual = false;
			if (recorded.length) {
				p.ops.push({ kind: 'move_consumption', from_item_id: item.id, to_key: key, from_period: cut });
				p.warn(
					'consumption_quantity_kept',
					`Los consumos registrados de "${item.product_name}" desde el ${cut} (${recorded.length}) se conservan y se tarifan con el modelo nuevo`
				);
			}
			p.touchRsm(cut);
			mrrDelta = p.toContract(round2(monthlyNew - oldMonthly), item.currency, cut);
			engineItem = renewalRow;
			summary = {
				item_id: item.id,
				cut,
				billing_method_only: methodOnly,
				model_before: current?.model ?? 'standard',
				quantity_type_before: current?.quantity_type ?? 'fixed',
				model_after: spec?.model ?? 'standard',
				quantity_type_after: spec?.quantity_type ?? 'fixed',
				base_quantity: quantity,
				billing_method_before: item.billing_method ?? 'Anticipado',
				billing_method_after: billingMethod,
				monthly_before: oldMonthly,
				monthly_after: monthlyNew,
				supersedes_price_id: item.price_id ?? null,
				consumption_periods: recorded.map((entry) => entry.period_start),
				...(priceUpdate ? { price_update: true, manual_periods: [...manualKept.keys()].sort(), renewal_item_id: successor?.id ?? null } : {}),
			};
			keptManual = { key, periods: manualKept };
		}
	}
	if (engineItem) p.addGeneratedInvoices([engineItem], 'cycle');
	if (keptManual) keepManualSource(p, keptManual.key, keptManual.periods);
	p.closeHeaders(methodOnly ? 'Cambio de modo de cobro' : priceUpdate ? 'Actualización de precio' : 'Cambio de modelo de precio');
	p.mrrDelta = round2(mrrDelta);
	const type = Math.abs(mrrDelta) < 0.005 ? 'RENEWAL' : mrrDelta > 0 ? 'UPSELL' : 'DOWNSELL';
	if (priceUpdate && !methodOnly)
		return p.finish({
			type,
			subtype: 'price_update',
			title: 'Actualización de precio',
			description: item
				? `Se actualizó el precio de "${item.product_name}" (${priceModelName(spec?.model, spec?.quantity_type)}) desde el ${String(
						summary.cut ?? p.effective
					)}${mrrDelta ? ` · MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)}` : ''}`
				: 'Actualización de precio',
			amount_delta: round2(mrrDelta),
			items_affected: item ? [item.id] : [],
			metadata: { price_model: summary },
		});
	if (methodOnly)
		return p.finish({
			type,
			subtype: 'billing_method',
			title: 'Cambio de modo de cobro',
			description: item
				? `"${item.product_name}" pasa a cobro ${billingMethod.toLowerCase()} desde el ${String(summary.cut ?? p.effective)}`
				: 'Cambio de modo de cobro',
			amount_delta: 0,
			items_affected: item ? [item.id] : [],
			metadata: { price_model: summary },
		});

	return p.finish({
		type,
		subtype: 'price_model',
		title: 'Cambio de modelo de precio',
		description: item
			? `"${item.product_name}" pasa a precio ${priceModelName(spec?.model, spec?.quantity_type)} desde el ${String(summary.cut ?? p.effective)}${
					mrrDelta ? ` · MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)}` : ''
				}`
			: 'Cambio de modelo de precio',
		amount_delta: round2(mrrDelta),
		items_affected: item ? [item.id] : [],
		metadata: { price_model: summary },
	});
}

/**
 * IVA de las Por Emitir según la familia del documento (`resolveTaxRate`: exportación 0; Colombia 0; la tasa del documento tributario si
 * la tiene y es de esa familia; si no, la de la compañía). `document` permite evaluar el documento NUEVO de un cambio de condiciones.
 */
export const taxRateFor = (
	documentType: string,
	contract: ChangeContractRow,
	document: TaxDocumentRate | null = contract.tax_document_type_id
		? { kind: contract.tax_document_type_kind, tax_rate: contract.tax_document_tax_rate ?? null }
		: null
): number =>
	resolveTaxRate({ documentType, companyCountry: contract.company.country, companyTaxRate: contract.company.tax_rate, document }).rate ?? 0;

/**
 * Documento, tipo de exportación e IVA nuevos en las Por Emitir desde la fecha efectiva (cambio de documento, solo o junto con la razón
 * social). `export_type` es lo que el envío al ERP mira para saber si la factura es de exportación.
 */
const retaxPending = (p: Planner, pending: ChangeInvoiceRow[], documentType: string, taxRate: number) => {
	if (!pending.length) return;
	p.ops.push({
		kind: 'update_invoices_document',
		invoice_ids: pending.map((invoice) => invoice.id),
		document_type: documentType,
		export_type: documentType === 'FACTURA_EXPORTACION' ? 1 : 0,
		tax_rate: taxRate,
	});
};

export function planBillingConditions(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'billing_conditions');
	const change = req.change;
	const contract = ctx.contract;
	const before: Record<string, unknown> = {};
	const after: Record<string, unknown> = {};
	const pending = ctx.invoices.filter(isEditablePending).filter((invoice) => (invoice.issue_date ?? '') >= p.effective);
	const pendingIds = pending.map((invoice) => invoice.id);
	const pendingCount = pending.length;
	const has = (key: keyof ContractChangeDto) => change[key] !== undefined;
	const track = (key: string, valueBefore: unknown, valueAfter: unknown) => {
		before[key] = valueBefore;
		after[key] = valueAfter;
		p.contractSet[key] = valueAfter;
	};

	p.assertState();

	// Condición de pago: solo las facturas nuevas recalculan el vencimiento (S4-10); el preview dice cuántas conservan la anterior.
	if (has('payment_terms')) {
		const terms = change.payment_terms === null ? null : cleanPaymentTerms(change.payment_terms);

		if (change.payment_terms !== null && !terms) p.error('change.payment_terms', 'Condición de pago inválida');
		else if (JSON.stringify(terms) !== JSON.stringify(cleanPaymentTerms(contract.payment_terms))) {
			track('payment_terms', cleanPaymentTerms(contract.payment_terms), terms);
			if (pendingCount)
				p.warn(
					'pending_invoices_keep_old_terms',
					`${pendingCount} factura(s) por emitir conservan el vencimiento calculado con la condición anterior (S4-10)`
				);
		}
	}
	if (has('invoice_terms_and_conditions')) {
		const text =
			change.invoice_terms_and_conditions === null || change.invoice_terms_and_conditions?.trim() === ''
				? null
				: change.invoice_terms_and_conditions!;

		if (text !== contract.invoice_terms_and_conditions) {
			track('invoice_terms_and_conditions', contract.invoice_terms_and_conditions, text);
			// Con `apply_to_pending` el servicio informa `pending_invoices_updated` / `pending_invoices_skipped` (necesita leer las facturas).
			if (pendingCount && change.apply_to_pending !== true)
				p.warn(
					'pending_invoices_keep_old_terms',
					`${pendingCount} factura(s) por emitir conservan su texto de condiciones (se copia al crearlas)`
				);
		}
	}
	if (change.apply_to_pending === true && !('invoice_terms_and_conditions' in after))
		p.error('apply_to_pending', 'apply_to_pending requiere un cambio en las condiciones de factura (invoice_terms_and_conditions)');
	// Documento tributario del contrato (Domi 02-11, bug B: facturas de exportación MX/PE con IVA nacional). Cambia solo, para todo el
	// contrato: las Por Emitir desde la fecha efectiva toman documento, tipo de exportación (`export_type`, lo que el ERP mira) e IVA nuevos;
	// las emitidas no se tocan. Mandar el mismo documento no cuenta como cambio. Hasta el 02-11 el cambio sin razón social se bloqueaba
	// (ronda 4, Domi 03-10); con razón social nueva sigue viajando en `change_entity`.
	let documentAfter: { id: string | null; family: string; label: string; rate: number } | null = null;

	if (has('tax_document_type_id')) {
		const document = ctx.tax_document_type;

		if (!document) p.error('change.tax_document_type_id', 'El documento tributario no existe o no corresponde al país de la compañía emisora');
		else if (document.id !== contract.tax_document_type_id) {
			const family = documentTypeFromKind(document.kind);

			documentAfter = {
				id: document.id,
				family,
				label: `${document.code} ${document.name}`,
				rate: taxRateFor(family, contract, { kind: document.kind, tax_rate: document.tax_rate ?? null }),
			};
		}
	} else if (has('document_type') && change.document_type !== contract.document_type) {
		if (contract.tax_document_type_id) p.error('change.document_type', 'El contrato usa el catálogo de documentos: indica tax_document_type_id');
		else
			documentAfter = {
				id: null,
				family: change.document_type!,
				label: change.document_type!,
				rate: taxRateFor(change.document_type!, contract, null),
			};
	}
	if (documentAfter) {
		if (documentAfter.id) track('tax_document_type_id', contract.tax_document_type_id, documentAfter.id);
		track('document_type', contract.document_type, documentAfter.family);
		after.tax_rate = documentAfter.rate;
		const retaxable = pending.filter((invoice) => !p.skipPartial(invoice));

		if (retaxable.length) {
			retaxPending(p, retaxable, documentAfter.family, documentAfter.rate);
			for (const invoice of retaxable) {
				p.updatedInvoices.push({
					id: invoice.id,
					invoice_number: invoice.invoice_number,
					issue_date: invoice.issue_date,
					lines_changed: invoice.lines.length,
					subtotal_before: invoice.subtotal,
					subtotal_after: invoice.subtotal,
					change: `documento ${documentAfter.label}${documentAfter.family === 'FACTURA_EXPORTACION' ? ' (exportación)' : ''}, IVA ${documentAfter.rate} %`,
				});
			}
		}
	}

	// Envío al ERP y emisión automática (S6-10) y referencias: contrato + Por Emitir desde la fecha efectiva.
	const sendAfter = has('auto_send_to_odoo') ? change.auto_send_to_odoo! : contract.auto_send_to_odoo;
	const invoiceAfter = has('auto_invoice') ? change.auto_invoice! : contract.auto_invoice;

	if (invoiceAfter && !sendAfter) p.error('change.auto_invoice', 'La emisión automática requiere el envío automático al ERP');
	if (has('auto_send_to_odoo') && sendAfter !== contract.auto_send_to_odoo) track('auto_send_to_odoo', contract.auto_send_to_odoo, sendAfter);
	const invoiceFields: Record<string, unknown> = {};

	if (has('auto_invoice') && invoiceAfter !== contract.auto_invoice) {
		track('auto_invoice', contract.auto_invoice, invoiceAfter);
		invoiceFields.auto_invoice = invoiceAfter;
	}
	if (Object.keys(invoiceFields).length && pendingIds.length) {
		p.ops.push({ kind: 'update_invoices_fields', invoice_ids: pendingIds, set: invoiceFields });
		for (const invoice of pending) {
			p.updatedInvoices.push({
				id: invoice.id,
				invoice_number: invoice.invoice_number,
				issue_date: invoice.issue_date,
				lines_changed: 0,
				subtotal_before: invoice.subtotal,
				subtotal_after: invoice.subtotal,
				change: 'emisión automática',
			});
		}
	}
	// Requiere OC/HES (Domi 26-10, caso NUR SRL): la marca no depende del período, así que va a TODAS las Por Emitir vivas, también las
	// atrasadas (apagarla las libera; encenderla las vuelve a exigir). Las emitidas no se tocan; un borrador en el ERP sí recibe la marca,
	// porque no viaja al ERP: decide si la factura se emite.
	if (has('requires_references_for_billing') && change.requires_references_for_billing !== contract.requires_references_for_billing) {
		const requires = change.requires_references_for_billing === true;
		const allPending = ctx.invoices.filter(isEditablePending);

		track('requires_references_for_billing', contract.requires_references_for_billing, requires);
		if (allPending.length) {
			p.ops.push({
				kind: 'update_invoices_fields',
				invoice_ids: allPending.map((invoice) => invoice.id),
				set: { requires_references_for_billing: requires },
			});
			for (const invoice of allPending) {
				p.updatedInvoices.push({
					id: invoice.id,
					invoice_number: invoice.invoice_number,
					issue_date: invoice.issue_date,
					lines_changed: 0,
					subtotal_before: invoice.subtotal,
					subtotal_after: invoice.subtotal,
					change: requires ? 'exige OC/HES' : 'deja de exigir OC/HES',
				});
			}
			const withoutReference = allPending.filter((invoice) => (invoice.references_count ?? 0) === 0);

			if (requires && withoutReference.length)
				p.warn(
					'pending_invoices_without_reference',
					`${withoutReference.length === 1 ? '1 factura por emitir queda' : `${withoutReference.length} facturas por emitir quedan`} sin referencia y no se ${
						withoutReference.length === 1 ? 'emitirá' : 'emitirán'
					} hasta tener una: ${withoutReference
						.slice(0, 8)
						.map((invoice) => invoice.invoice_number ?? invoice.issue_date ?? invoice.id)
						.join(', ')}${withoutReference.length > 8 ? '…' : ''}`
				);
		}
	}
	// Multiempresa: marca informativa (lista, filtro y chip del 360); solo contrato e Historial.
	if (has('requires_multicompany_billing') && change.requires_multicompany_billing !== (contract.requires_multicompany_billing === true)) {
		track('requires_multicompany_billing', contract.requires_multicompany_billing === true, change.requires_multicompany_billing === true);
	}
	// Multimoneda desde las condiciones: misma regla que `planMulticurrency` (apagar con ítems en otra moneda se bloquea).
	if (has('requires_multicurrency_billing') && change.requires_multicurrency_billing !== (contract.requires_multicurrency_billing === true)) {
		const enabled = change.requires_multicurrency_billing === true;
		const contractCode = upperCode(contract.contract_currency);
		const foreign = enabled ? [] : ctx.items.filter((item) => (upperCode(item.currency) || contractCode) !== contractCode);

		if (foreign.length)
			p.block(
				MULTICURRENCY_CODES.foreign_currency_items_present,
				`No se puede desactivar multimoneda: ${foreign.length === 1 ? 'el ítem' : 'los ítems'} ${foreign
					.map((item) => `"${item.product_name ?? item.id}" (${upperCode(item.currency)})`)
					.join(', ')} ${foreign.length === 1 ? 'está' : 'están'} en otra moneda que la del contrato (${contractCode})`,
				'Los ítems en otra moneda (vigentes o históricos) mantienen el contrato multimoneda'
			);
		else {
			before.requires_multicurrency_billing = contract.requires_multicurrency_billing === true;
			after.requires_multicurrency_billing = enabled;
			p.multicurrencyAfter = enabled;
			p.ops.push({ kind: 'set_multicurrency', enabled });
		}
	}
	if (has('group_invoices_by_period') && change.group_invoices_by_period !== contract.group_invoices_by_period) {
		track('group_invoices_by_period', contract.group_invoices_by_period, change.group_invoices_by_period);
		if (pendingCount)
			p.warn(
				'pending_invoices_keep_grouping',
				`${pendingCount} factura(s) por emitir conservan su agrupación; la nueva rige para lo que se genere después`
			);
	}
	// Moneda y política de tipo de cambio de facturación (S6-1/S6-2): solo las Por Emitir desde la fecha efectiva.
	const contractCurrency = upper(contract.contract_currency);
	const currencyBefore = upper(contract.invoice_currency) || contractCurrency;
	const currencyAfter = has('invoice_currency') ? upper(change.invoice_currency) : currencyBefore;
	// Multimoneda (spec §6): los pares que convierten son las monedas de ítem ≠ moneda de factura; la política aplica a cada par.
	const multi = p.multicurrency;
	const itemCurrencies = [...new Set(ctx.items.map((item) => upperCode(item.currency) || contractCurrency))];
	const converting = multi ? itemCurrencies.filter((code) => code !== currencyAfter) : currencyAfter !== contractCurrency ? [contractCurrency] : [];
	const policyBefore = contract.fx_invoice_policy ?? 'spot';
	const policyAfter = has('fx_invoice_policy') ? change.fx_invoice_policy! : converting.length === 0 ? 'spot' : policyBefore;
	const newRates = (change.fx_invoice_rates ?? []).map((rate, index) => {
		const from =
			upperCode(rate.from_currency) || (multi ? (itemCurrencies.length > 1 ? '' : (converting[0] ?? contractCurrency)) : contractCurrency);

		if (!from)
			p.error(
				`change.fx_invoice_rates.${index}.from_currency`,
				'Indica de qué moneda es la tasa: el contrato tiene ítems en más de una moneda'
			);
		else if (!converting.includes(from))
			p.error(
				`change.fx_invoice_rates.${index}.from_currency`,
				`Ningún ítem en ${from} se factura en ${currencyAfter}: la tasa ${from} → ${currencyAfter} no aplica`
			);

		return {
			from_currency: from,
			to_currency: currencyAfter,
			rate: Number(rate.rate),
			period_start: rate.period_start ?? p.effective,
			period_end: rate.period_end ?? '9999-12-31',
		};
	});

	if (currencyAfter === UF_CURRENCY) p.block('uf_invoice_currency', 'La UF no se factura: elige la moneda en que se emite (por ejemplo, CLP)');
	if (!multi && currencyAfter !== contractCurrency && policyAfter === 'fixed' && !contract.fx_invoice_rates.length && !newRates.length) {
		p.warn('fixed_fx_without_rate', 'Tipo de cambio fijo sin tasas cargadas: cada factura pide su tasa antes de emitir');
	}
	if (multi && policyAfter === 'fixed') {
		// Multimoneda: una tasa por cada par nuevo (400 con el par faltante); la cobertura por período se bloquea por factura más abajo.
		const known = [...contract.fx_invoice_rates, ...newRates];

		for (const code of converting) {
			const covered = known.some(
				(rate) =>
					(upperCode(rate.from_currency) === code && upperCode(rate.to_currency) === currencyAfter) ||
					(upperCode(rate.from_currency) === currencyAfter && upperCode(rate.to_currency) === code)
			);

			if (!covered)
				p.warn('fixed_fx_without_rate', `Con tipo de cambio fijo falta la tasa ${code} → ${currencyAfter}: se carga antes de emitir`);
		}
	}
	if (currencyAfter !== currencyBefore || policyAfter !== policyBefore || newRates.length) {
		if (currencyAfter !== currencyBefore) track('invoice_currency', currencyBefore, currencyAfter);
		if (policyAfter !== policyBefore) {
			track('fx_invoice_policy', policyBefore, policyAfter);
			p.contractSet.fx_invoice_confirmed_at = new Date().toISOString();
		}
		if (newRates.length) {
			p.ops.push({ kind: 'insert_fx_rates', rates: newRates });
			after.fx_invoice_rates_added = newRates.length;
		}
		const allRates: FxPeriodRate[] = [...contract.fx_invoice_rates, ...newRates.map((rate) => ({ ...rate, created_at: '9999' }))];
		const targets: Extract<WriteOp, { kind: 'update_invoices_fx' }>['targets'] = [];
		const keptFx: ChangeInvoiceRow[] = [];

		for (const invoice of pending) {
			// Facturada por OC (fija) o con tasa fijada por factura (manual / neto exacto): conserva su moneda y tasa.
			if (p.skipPartial(invoice)) continue;
			if (hasPerInvoiceFx(invoice)) {
				keptFx.push(invoice);
				continue;
			}
			const periodStart = invoice.lines.map((line) => line.billing_period_start ?? '').sort()[0] || invoice.issue_date || p.effective;

			if (multi) {
				// Multimoneda: cada línea con la tasa de su par (fija) o NULL (spot); el encabezado toma la del único par convertidor.
				const valuation = valuateLinesByPair(
					invoice.lines.map((line) => ({
						id: line.id,
						currency: upperCode(line.currency) || upperCode(invoice.contract_currency) || contractCurrency,
						unit_price: line.unit_price,
						subtotal: line.subtotal,
						tax_amount: line.tax_amount,
						period_start: line.billing_period_start ?? periodStart,
						plain_quantity: plainQuantityOf({ quantity: line.quantity, unit_price: line.unit_price, breakdown: line.pricing_breakdown }),
					})),
					currencyAfter,
					(line) => (policyAfter === 'fixed' ? findFixedRate(allRates, line.currency, currencyAfter, line.period_start) : null),
					invoice.tax_rate
				);

				if (policyAfter === 'fixed')
					for (const line of valuation.lines.filter((row) => row.fx === null)) {
						p.warn(
							'fixed_fx_without_rate',
							`La factura del ${invoice.issue_date} no tiene tasa ${line.currency} → ${currencyAfter} para el período de una de sus líneas · se carga antes de emitir`
						);
					}
				targets.push({
					invoice_id: invoice.id,
					fx: valuation.fx,
					lines: valuation.lines.map((line) => ({
						line_id: line.id,
						fx: line.fx,
						amounts:
							line.subtotal === null
								? null
								: { unit_price: line.unit_price!, subtotal: line.subtotal, tax: line.tax!, total: line.total! },
					})),
				});
				p.updatedInvoices.push({
					id: invoice.id,
					invoice_number: invoice.invoice_number,
					issue_date: invoice.issue_date,
					lines_changed: invoice.lines.length,
					subtotal_before: invoice.subtotal,
					subtotal_after: invoice.subtotal,
					change: `moneda ${currencyAfter}${valuation.pairs.length ? `, pares ${valuation.pairs.join(', ')}${valuation.invoice ? ' a tasa fija' : ' (se valorizan al emitir)'}` : ''}`,
				});
				continue;
			}
			let fx: number | null = currencyAfter === contractCurrency ? 1 : null;

			if (currencyAfter !== contractCurrency && policyAfter === 'fixed') {
				fx = findFixedRate(allRates, contractCurrency, currencyAfter, periodStart);
				if (fx === null) {
					p.warn(
						'fixed_fx_without_rate',
						`La factura del ${invoice.issue_date} no tiene tasa ${contractCurrency} → ${currencyAfter} para su período (desde el ${periodStart}) · se carga antes de emitir`
					);
				}
			}
			targets.push({ invoice_id: invoice.id, fx });
			p.updatedInvoices.push({
				id: invoice.id,
				invoice_number: invoice.invoice_number,
				issue_date: invoice.issue_date,
				lines_changed: invoice.lines.length,
				subtotal_before: invoice.subtotal,
				subtotal_after: invoice.subtotal,
				change: `moneda ${currencyAfter}${fx === 1 ? '' : fx !== null ? `, tipo de cambio fijo ${fx}` : ', se valoriza al emitir'}`,
			});
		}
		if (targets.length) p.ops.push({ kind: 'update_invoices_fx', targets, invoice_currency: currencyAfter });
		// Soporte 10-11: la política nueva también alcanza a los orígenes de una unificada Por Emitir (sin borrador en el ERP), que el servicio
		// vuelve a copiar; se pregunta igual que en los demás cambios (`assertNoUnified`), que aquí no aplica porque no hay ítems ni rango.
		const resynced = new Set<string>();

		for (const invoice of pending) {
			if (!invoice.consolidated_into_invoice_id || !isOriginOfEditableUnified(invoice) || resynced.has(invoice.consolidated_into_invoice_id))
				continue;
			if (!targets.some((target) => target.invoice_id === invoice.id)) continue;
			resynced.add(invoice.consolidated_into_invoice_id);
			p.warn(
				'unified_resync',
				`¿Aplicar la nueva política de tipo de cambio a la factura unificada ${unifiedLabel(invoice.unified_number, invoice.unified_issue_date)}? Al confirmar, la tasa se aplica a sus facturas de origen y la unificada se actualiza sola, conservando OC, fecha y glosas`
			);
		}
		if (keptFx.length)
			p.warn(
				'invoice_fx_kept',
				`${keptFx.map((invoice) => invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`).join(', ')}: ${
					keptFx.length === 1 ? 'tiene' : 'tienen'
				} un tipo de cambio fijado por factura y ${keptFx.length === 1 ? 'conserva' : 'conservan'} su moneda y tasa (cámbialo desde la factura)`
			);
	}
	// Auto-renovación (§9.3.5): `auto_renew` de los ítems recurrentes vivos (sin baja ni renovación); apagado, el job no los propone.
	// Por producto (30-11): la marca no se lee ni se escribe en los ajustes de aumento, que se renuevan dentro de su producto.
	const autoRenewItems = has('auto_renew')
		? liveRecurring(ctx.items).filter((item) => !isProductAdjustment(item) && item.auto_renew !== change.auto_renew)
		: [];

	for (const item of autoRenewItems) {
		p.ops.push({ kind: 'update_item', item_id: item.id, set: { auto_renew: change.auto_renew! } });
		p.itemsAfter.find((row) => row.id === item.id)!.auto_renew = change.auto_renew!;
	}
	if (autoRenewItems.length) {
		before.auto_renew = !change.auto_renew;
		after.auto_renew = change.auto_renew;
		after.auto_renew_items = autoRenewItems.map((item) => item.id);
	}
	// Multimoneda desde las condiciones: encendida/apagada (op) o apagado bloqueado por ítems en otra moneda (se informa el bloqueo).
	const multicurrencyToggled =
		p.ops.some((op) => op.kind === 'set_multicurrency') ||
		p.blockers.some((blocker) => blocker.code === MULTICURRENCY_CODES.foreign_currency_items_present);

	if (!p.errors.length && !Object.keys(p.contractSet).length && !newRates.length && !autoRenewItems.length && !multicurrencyToggled) {
		p.error('change', 'Indica qué condición cambiar: no hay diferencias con las condiciones actuales');
	}
	const changed = Object.keys(before);

	return p.finish({
		type: 'CONDITIONS_UPDATED',
		subtype: null,
		title: 'Condiciones de facturación actualizadas',
		description:
			`Se actualizaron ${changed.length ? changed.join(', ') : 'las tasas de tipo de cambio'} de ${contract.contract_number ?? ''} desde el ${p.effective}`.replace(
				/\s+/g,
				' '
			),
		amount_delta: 0,
		items_affected: [],
		metadata: {
			changed_fields: changed,
			fields_before: before,
			fields_after: after,
			pending_invoices_updated: p.updatedInvoices.length,
			// Multimoneda: pares de las tasas agregadas.
			...(multi ? { fx_invoice_rate_pairs: [...new Set(newRates.map((rate) => pairKey(rate.from_currency, rate.to_currency)))] } : {}),
		},
	});
}

export function planChangeEntity(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'change_entity');
	const change = req.change;
	const contract = ctx.contract;
	let entity = ctx.new_entity;
	let entityCreated = false;

	p.assertState();
	if (change.client_id)
		p.error(
			'change.client_id',
			'Cambiar el cliente comercial de un contrato activo está fuera de las modificaciones (spec §9.1 #10): solo se cambia la razón social dentro del mismo cliente'
		);
	if (change.new_entity && change.client_entity_id)
		p.error('change.new_entity', 'Indica la razón social existente (client_entity_id) o la nueva (new_entity), no ambas');
	else if (change.new_entity) {
		// §9.3.10: se busca por identificador tributario normalizado en el holding antes de crear.
		const lookup = ctx.entity_lookup ?? null;
		const requested = change.new_entity;

		if (!requested.legal_name?.trim()) p.error('change.new_entity.legal_name', 'Escribe la razón social');
		if (!normalizeTaxId(requested.tax_id)) p.error('change.new_entity.tax_id', 'Escribe el identificador tributario');
		if (!requested.country?.trim()) p.error('change.new_entity.country', 'Escribe el país');
		if (!contract.client_id) p.error('change.new_entity', 'El contrato no tiene cliente comercial al que ligar la razón social');
		if (lookup && !lookup.belongs_to_client) {
			p.block(
				'entity_belongs_to_other_client',
				`La razón social ${lookup.legal_name ?? ''} (${lookup.tax_id ?? requested.tax_id}) ya existe en el holding ligada a otro cliente comercial`.replace(
					/\s+/g,
					' '
				),
				'Cambiar de cliente comercial está fuera de las modificaciones: revisa el identificador tributario'
			);
			entity = null;
		} else if (lookup) {
			p.warn(
				'entity_already_exists',
				`Ya existe la razón social ${lookup.legal_name ?? ''} con el identificador ${lookup.tax_id ?? requested.tax_id}: se usa esa (no se crea otra)`.replace(
					/\s+/g,
					' '
				)
			);
			entity = lookup;
			if (lookup.id === contract.client_entity_id) p.error('change.new_entity.tax_id', 'El contrato ya tiene esa razón social');
		} else if (!p.errors.length) {
			entityCreated = true;
			p.ops.push({
				kind: 'insert_entity',
				entity: {
					client_id: contract.client_id!,
					legal_name: requested.legal_name.trim(),
					tax_id: requested.tax_id.trim(),
					country: requested.country.trim(),
					address: requested.address?.trim() || null,
					email: requested.email?.trim() || null,
					payment_terms: cleanPaymentTerms(requested.payment_terms ?? null),
				},
			});
			entity = {
				id: NEW_ENTITY_KEY,
				legal_name: requested.legal_name.trim(),
				tax_id: requested.tax_id.trim(),
				country: requested.country.trim(),
				belongs_to_client: true,
			};
		}
	} else if (!change.client_entity_id) p.error('change.client_entity_id', 'Indica la razón social nueva (client_entity_id o new_entity)');
	else if (!entity) p.error('change.client_entity_id', 'La razón social no existe en el holding');
	else if (!entity.belongs_to_client) p.error('change.client_entity_id', 'La razón social no pertenece al cliente comercial del contrato');
	else if (entity.id === contract.client_entity_id) p.error('change.client_entity_id', 'El contrato ya tiene esa razón social');
	// `trg_period_guard_contracts` bloquea el cambio de razón social si algún ítem tiene inicio en período cerrado.
	const cutoff = contract.cutoff_date;

	if (cutoff && ctx.items.some((item) => item.start_date && item.start_date <= cutoff)) {
		p.block(
			'period_closed',
			`El contrato tiene ítems que parten en un período cerrado (cierre al ${cutoff}): la razón social no se puede cambiar`,
			REOPEN_PERIOD_STEP
		);
	}
	// Ronda 4 de Configuración (Domi 03-10): el documento tributario solo cambia junto con la razón social; este es su camino. Con catálogo:
	// `tax_document_type_id` del país de la compañía emisora; sin catálogo: `document_type` (familia) en vez de la derivada por país.
	let newDocument: { id: string; label: string; family: string; rate: TaxDocumentRate } | null = null;

	if (change.tax_document_type_id) {
		if (!ctx.tax_document_type)
			p.error('change.tax_document_type_id', 'El documento tributario no existe o no corresponde al país de la compañía emisora');
		else if (ctx.tax_document_type.id !== contract.tax_document_type_id)
			newDocument = {
				id: ctx.tax_document_type.id,
				label: `${ctx.tax_document_type.code} ${ctx.tax_document_type.name}`,
				family: documentTypeFromKind(ctx.tax_document_type.kind),
				rate: { kind: ctx.tax_document_type.kind, tax_rate: ctx.tax_document_type.tax_rate ?? null },
			};
	} else if (change.document_type && contract.tax_document_type_id)
		p.error('change.document_type', 'El contrato usa el catálogo de documentos: indica tax_document_type_id');
	if (!entity || p.errors.length)
		return p.finish({
			type: 'ENTITY_CHANGED',
			subtype: null,
			title: 'Cambio de razón social',
			description: '',
			amount_delta: 0,
			items_affected: [],
		});

	p.contractSet = { client_entity_id: entity.id, legal_client_name: entity.legal_name };
	// Las facturadas por OC quedan fijas (se avisan con `partial_billing_skipped`).
	const pending = (
		change.apply_to_pending_invoices === false
			? []
			: ctx.invoices.filter(isEditablePending).filter((invoice) => (invoice.issue_date ?? '') >= p.effective)
	).filter((invoice) => !p.skipPartial(invoice));
	// Tipo de documento: sin catálogo, se re-deriva por país emisor vs receptor (S1-7); con catálogo, se avisa si el país cambia.
	const familyBefore = contract.document_type ?? suggestDocumentType(contract.company.country, contract.entity.country);
	const familyAfter =
		!contract.tax_document_type_id && change.document_type ? change.document_type : suggestDocumentType(contract.company.country, entity.country);
	const documentChanges = familyAfter !== familyBefore && !contract.tax_document_type_id;
	const retaxed = new Set<string>();
	const newDocumentRate = newDocument ? taxRateFor(newDocument.family, contract, newDocument.rate) : null;

	if (newDocument) {
		// Documento nuevo: el IVA de las Por Emitir desde la fecha efectiva se recalcula con el resolver único (`resolveTaxRate`).
		p.contractSet.tax_document_type_id = newDocument.id;
		p.contractSet.document_type = newDocument.family;
		if (pending.length) {
			p.ops.push({
				kind: 'update_invoices_fields',
				invoice_ids: pending.map((invoice) => invoice.id),
				set: { client_entity_id: entity.id, client_tax_id: entity.tax_id },
			});
			retaxPending(p, pending, newDocument.family, newDocumentRate!);
		}
	} else if (pending.length && documentChanges) {
		p.ops.push({
			kind: 'update_invoices_fields',
			invoice_ids: pending.map((invoice) => invoice.id),
			set: { client_entity_id: entity.id, client_tax_id: entity.tax_id },
		});
	} else if (pending.length) {
		// IVA de cada Por Emitir re-derivado de su documento como en el editor (`taxRateForDocument`) y guardado normalizado (0,19 → 19).
		const byRate = new Map<number, ChangeInvoiceRow[]>();
		const byDocument = new Map<string, { document_type: string; tax_rate: number; invoices: ChangeInvoiceRow[] }>();

		for (const invoice of pending) {
			const documentType = invoice.document_type ?? familyBefore;
			const rate = taxRateFor(documentType, contract);

			byRate.set(rate, [...(byRate.get(rate) ?? []), invoice]);
			if (rate !== invoice.tax_rate) {
				const key = `${documentType}|${rate}`;
				const group = byDocument.get(key) ?? { document_type: documentType, tax_rate: rate, invoices: [] };

				group.invoices.push(invoice);
				byDocument.set(key, group);
				retaxed.add(invoice.id);
			}
		}
		for (const [rate, invoices] of byRate)
			p.ops.push({
				kind: 'update_invoices_fields',
				invoice_ids: invoices.map((invoice) => invoice.id),
				set: { client_entity_id: entity.id, client_tax_id: entity.tax_id, tax_rate: rate },
			});
		for (const group of byDocument.values())
			p.ops.push({
				kind: 'update_invoices_document',
				invoice_ids: group.invoices.map((invoice) => invoice.id),
				document_type: group.document_type,
				export_type: group.document_type === 'FACTURA_EXPORTACION' ? 1 : 0,
				tax_rate: group.tax_rate,
			});
		if (retaxed.size)
			p.warn(
				'tax_rate_rederived',
				`${retaxed.size} factura(s) por emitir recalculan su IVA según su documento (${[...byDocument.values()]
					.map((group) => `${group.document_type} ${group.tax_rate} %`)
					.join(', ')})`
			);
	}
	let docChange = '';

	if (newDocument) docChange = `, documento ${newDocument.label}, IVA ${newDocumentRate} %`;
	else if (familyAfter !== familyBefore) {
		if (contract.tax_document_type_id) {
			p.warn(
				'document_type_review',
				`La razón social nueva es de ${entity.country ?? 'otro país'}: revisa el documento tributario del contrato (hoy del catálogo)`
			);
		} else {
			p.contractSet.document_type = familyAfter;
			const taxRate = taxRateFor(familyAfter, contract);

			docChange = `, documento ${familyAfter}, IVA ${taxRate} %`;
			if (pending.length)
				p.ops.push({
					kind: 'update_invoices_document',
					invoice_ids: pending.map((invoice) => invoice.id),
					document_type: familyAfter,
					export_type: familyAfter === 'FACTURA_EXPORTACION' ? 1 : 0,
					tax_rate: taxRate,
				});
			p.warn('document_type_changed', `El tipo de documento pasa de ${familyBefore} a ${familyAfter} por el país de la razón social nueva`);
		}
	}
	for (const invoice of pending) {
		p.updatedInvoices.push({
			id: invoice.id,
			invoice_number: invoice.invoice_number,
			issue_date: invoice.issue_date,
			lines_changed: docChange || retaxed.has(invoice.id) ? invoice.lines.length : 0,
			subtotal_before: invoice.subtotal,
			subtotal_after: invoice.subtotal,
			change: `receptor ${entity.legal_name ?? entity.id}${docChange}${retaxed.has(invoice.id) ? `, IVA ${taxRateFor(invoice.document_type ?? familyBefore, contract)} %` : ''}`,
		});
	}

	return p.finish({
		type: 'ENTITY_CHANGED',
		subtype: null,
		title: 'Cambio de razón social',
		description: `La razón social receptora pasa de ${contract.entity.legal_name ?? contract.client_entity_id ?? '—'} a ${entity.legal_name ?? entity.id} desde el ${p.effective}${newDocument ? ` con documento ${newDocument.label}` : ''}; ${pending.length} factura(s) por emitir reasignadas`,
		amount_delta: 0,
		items_affected: [],
		metadata: {
			entity_before: { id: contract.client_entity_id, legal_name: contract.entity.legal_name, tax_id: contract.entity.tax_id },
			entity_after: { id: entity.id, legal_name: entity.legal_name, tax_id: entity.tax_id },
			// §9.3.10: la razón social se creó en el mismo acto (`client_entities` + `client_entity_clients` is_primary = false).
			entity_created: entityCreated,
			pending_invoices_updated: pending.length,
			// Ronda 4: documento tributario cambiado en el mismo acto (antes y después) y el IVA con que quedan las Por Emitir.
			...(newDocument
				? {
						tax_document_before: { id: contract.tax_document_type_id, document_type: contract.document_type },
						tax_document_after: { id: newDocument.id, document_type: newDocument.family, tax_rate: newDocumentRate },
					}
				: {}),
			// Antes de cada Por Emitir reasignada (para revertir o auditar): receptor y su identificador tributario.
			invoices_before: pending.map((invoice) => ({
				id: invoice.id,
				client_entity_id: invoice.client_entity_id,
				client_tax_id: invoice.client_tax_id ?? null,
			})),
		},
	});
}

// ------------------------------------------------------------------ reactivar (§9.3.2)

/**
 * `reactivate { items?[{ item_id, quantity?, unit_price? }] }` (§9.3.2, S2-8/S3-9): sin lista = todo lo que canceló la cancelación del
 * contrato (ítems con el `churn_date` del contrato). Rama por fecha del churn y cierre de período (S5-7):
 * - (a) churn **aún no vigente** (`churn_date > hoy`) → **anular**: se quita el espejo CHURN/DOWNSELL (sin facturas propias), se limpian
 *   `churn_date`/`churn_monthly_amount`, se cancelan las NC de la baja pendientes de emisión electrónica y el generador rehace las PE de lo no cubierto;
 * - (b) **vigente, mes abierto** → **revertir**: igual que (a); las NC ya emitidas quedan (`credit_notes_issued_kept`) y sus días se vuelven
 *   a facturar en PE nuevas;
 * - (c) **mes cerrado** (`churn_date ≤ cierre`) → ítems **REACTIVATION** nuevos desde la fecha efectiva al valor anterior (editable),
 *   clasificados a nivel cliente (`classifyClientItem`: REACTIVATION si todos los contratos activados del cliente están cancelados, si no
 *   UPSELL/CROSS-SELL); facturas del generador.
 * El contrato Cancelado vuelve a `Activo` (explícito). El evento de baja original recibe `metadata.reversed_by`; el nuevo es
 * `CHURN_REVERSED` (a/b) o `REACTIVATION` (c). Bloqueos: `not_cancelled` (nada que reactivar), `period_closed` (rama c en mes cerrado).
 */
export function planReactivate(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'reactivate');
	const refs = (req.change.items ?? []) as Array<Record<string, unknown>>;
	const contract = ctx.contract;
	const contractCancelled = contract.status === CONTRACT_CANCELLED;
	const cutoff = contract.cutoff_date;
	const anchor = anchorDayOf(contract, ctx.items);
	const branches: NonNullable<ChangePreview['reactivation']> = [];
	const reactivationRows: NewItemRow[] = [];
	const cancelledCreditNotes = new Set<string>();
	const restore: Array<{ item: ChangeItemRow; from: string }> = [];
	const refById = new Map(refs.map((ref) => [String(ref.item_id ?? ''), ref]));
	let targets: ChangeItemRow[] = [];
	let mrrDelta = 0;

	p.assertState();
	if (refs.length) {
		for (const [index, ref] of refs.entries()) {
			const item = p.findItem(String(ref.item_id ?? ''), `change.items.${index}.item_id`);

			if (!item) continue;
			if (!item.churn_date || REMOVAL_CATEGORIES.has(item.categoria ?? '') || item.is_recurring === false)
				p.block('not_cancelled', `"${item.product_name}" no tiene una baja que revertir`, 'Elige ítems con baja (churn) registrada');
			else targets.push(item);
		}
	} else if (!contractCancelled) {
		p.block(
			'not_cancelled',
			'El contrato no está cancelado: indica los ítems con baja que vuelven',
			'Usa change.items con los ítems dados de baja que se reactivan'
		);
	} else {
		targets = ctx.items.filter(
			(item) =>
				item.churn_date &&
				item.is_recurring !== false &&
				!REMOVAL_CATEGORIES.has(item.categoria ?? '') &&
				(!contract.churn_date || item.churn_date === contract.churn_date)
		);
		if (!targets.length) p.block('not_cancelled', 'La cancelación no dejó ítems con baja que reactivar');
	}
	const others = ctx.client_contracts ?? [];
	const self = { status: contract.status, churn_date: contract.churn_date ?? null, product_ids: ctx.items.map((item) => item.product_id ?? '') };

	for (const item of targets) {
		const churn = item.churn_date!;
		const ref = refById.get(item.id);
		const mirror =
			ctx.items.find((row) => row.related_item_id === item.id && REMOVAL_CATEGORIES.has(row.categoria ?? '') && row.start_date === churn) ??
			null;
		const monthly = itemMonthly(item);

		if (!cutoff || churn > cutoff) {
			const branch = churn > ctx.today ? 'annul' : 'revert';

			branches.push({ item_id: item.id, branch, churn_date: churn, mirror_item_id: mirror?.id ?? null });
			if (mirror) {
				p.ops.push({ kind: 'delete_item', item_id: mirror.id });
				p.itemsAfter = p.itemsAfter.filter((row) => row.id !== mirror.id);
			}
			p.ops.push({ kind: 'update_item', item_id: item.id, set: { churn_date: null, churn_monthly_amount: null } });
			p.itemsAfter.find((row) => row.id === item.id)!.churn_date = null;
			p.adjusted.push(previewOf({ ...item, churn_date: null }));
			// NC de la baja aún sin emisión electrónica (espejo de la emitida; nacen Emitida, o Por Emitir las previas; la espejo completa nace
			// Cancelada con su emitida, 12-10): se retiran y, si era completa, la emitida vuelve a su estado anterior. Las ya emitidas
			// electrónicamente quedan y sus días se vuelven a facturar.
			for (const invoice of ctx.invoices.filter(
				(row) => /^NC$/i.test(row.document_type ?? '') && creditNotePendingEmission(row) && row.is_active
			)) {
				const own = invoice.lines.filter((line) => line.contract_item_id === item.id && (line.billing_period_start ?? '') >= churn);

				if (!own.length) continue;
				if (own.length === invoice.lines.length) {
					p.ops.push({
						kind: 'withdraw_credit_note',
						credit_note_id: invoice.id,
						note: `Retirada: se revirtió la baja del ${churn}`,
						restore: voidedRestore(ctx, invoice),
					});
					p.cancelledInvoices.push({ id: invoice.id, invoice_number: invoice.invoice_number, issue_date: invoice.issue_date });
				} else for (const line of own) p.deleteLine(invoice, line);
				cancelledCreditNotes.add(invoice.id);
			}
			const issuedCredit = ctx.invoices.filter(
				(row) =>
					/^NC$/i.test(row.document_type ?? '') &&
					!creditNotePendingEmission(row) &&
					(row.status !== 'Cancelada' || row.credit_type === 'cancellation') &&
					row.is_active &&
					row.lines.some((line) => line.contract_item_id === item.id && (line.billing_period_start ?? '') >= churn)
			);

			if (issuedCredit.length)
				p.warn(
					'credit_notes_issued_kept',
					`${issuedCredit.length === 1 ? 'La NC' : 'Las NC'} ${issuedCredit
						.map((row) => row.invoice_number ?? row.id)
						.join(
							', '
						)} de la baja de "${item.product_name}" ya ${issuedCredit.length === 1 ? 'está emitida y queda' : 'están emitidas y quedan'}: lo acreditado se vuelve a facturar en Por Emitir nuevas`
				);
			restore.push({ item, from: churn });
			mrrDelta += p.toContract(monthly, item.currency, item.start_date ?? churn);
			p.touchRsm(churn);
		} else {
			// (c) mes cerrado: REACTIVATION nuevo desde la fecha efectiva (no se reescribe el pasado cerrado).
			branches.push({ item_id: item.id, branch: 'reactivation', churn_date: churn, mirror_item_id: mirror?.id ?? null });
			p.assertOpenPeriod(p.effective);
			const start = p.effective;
			const end = item.end_date && item.end_date >= start ? item.end_date : itemEndDate(start, num(item.term_months) || 12);
			const term = monthsCeil(start, end);
			const pct = item.discount_type === 'Porcentaje' ? num(item.discount_value) : 0;
			const quantity = ref?.quantity !== undefined && ref?.quantity !== null ? num(ref.quantity) : num(item.quantity) || 1;
			const unit =
				ref?.unit_price !== undefined && ref?.unit_price !== null
					? num(ref.unit_price)
					: num(item.unit_price ?? num(item.annual_unit_price) / 12);
			const ownAnchor = validAnchorDay(item.billing_anchor_day) ? Number(start.slice(8, 10)) : null;
			const months = monthsBetween(start, end, ownAnchor ?? anchor);
			const price = round2(unit * quantity * months);
			const clientCategory = classifyClientItem([...others, self], item.product_id, start);
			const row: NewItemRow = {
				key: p.newKey(),
				product_id: item.product_id,
				product_name: item.product_name ?? 'Producto',
				account: item.account,
				item_type: item.item_type,
				unit_of_measure: item.unit_of_measure,
				categoria: clientCategory === 'UPSELL' || clientCategory === 'CROSS-SELL' ? clientCategory : 'REACTIVATION',
				quantity,
				unit_price: unit,
				annual_unit_price: round6(unit * 12),
				price_entry_mode: 'monthly',
				discount_type: pct > 0 ? 'Porcentaje' : null,
				discount_value: pct,
				price,
				final_price: round2(price * (1 - pct / 100)),
				currency: item.currency ?? contract.contract_currency,
				billing_frequency: item.billing_frequency ?? 'Mensual',
				billing_method: item.billing_method ?? 'Anticipado',
				is_recurring: true,
				start_date: start,
				end_date: end,
				term_months: term,
				related_item_id: item.id,
				// Reactivación que el cliente clasifica como UPSELL: son las unidades que vuelven (la agrupación las cuenta), no un ajuste de precio.
				...(clientCategory === 'UPSELL' ? adjustmentMark('quantity', 0, 0) : {}),
				renews_item_id: null,
				booking_date: p.effective,
				auto_renew: item.auto_renew,
				price_id: item.price_id,
				quote_item_id: null,
				billing_anchor_day: ownAnchor,
			};

			p.insertItem(row);
			reactivationRows.push(row);
			mrrDelta += p.toContract(round2(unit * quantity * (1 - pct / 100)), item.currency, start);
		}
	}
	p.addRestoredInvoices(restore.flatMap((entry) => p.restoreItemBilling(entry.item, entry.from, cancelledCreditNotes)));
	p.addGeneratedInvoices(reactivationRows, 'cycle');
	p.closeHeaders('Reactivación del contrato');
	if (contractCancelled && targets.length) p.contractSet = { status: 'Activo', churn_date: null, churn_reason_id: null, churn_reason: null };
	// El evento de baja original queda marcado (`metadata.reversed_by`) para auditar la reversión.
	const targetIds = new Set(targets.map((item) => item.id));
	const reversed = (ctx.churn_events ?? []).filter((event) => !event.reversed && event.items_affected.some((id) => targetIds.has(id)));

	if (reversed.length) p.ops.push({ kind: 'mark_events_reversed', event_ids: reversed.map((event) => event.id) });
	p.mrrDelta = round2(mrrDelta);
	p.extras.reactivation = branches;
	const kinds = new Set(branches.map((entry) => entry.branch));
	const type = kinds.has('reactivation') ? 'REACTIVATION' : 'CHURN_REVERSED';

	return p.finish({
		type,
		subtype: kinds.size > 1 ? 'mixed' : ([...kinds][0] ?? null),
		title: type === 'REACTIVATION' ? 'Reactivación (ítems nuevos)' : 'Baja revertida',
		description: `${type === 'REACTIVATION' ? 'Se reactivó' : 'Se revirtió la baja de'} ${targets
			.map((item) => item.product_name)
			.join(', ')}${contractCancelled ? `; ${contract.contract_number ?? 'el contrato'} vuelve a Activo` : ''}: MRR +${money(mrrDelta)}`,
		amount_delta: round2(mrrDelta),
		items_affected: targets.map((item) => item.id),
		metadata: {
			branches,
			reversed_events: reversed.map((event) => event.id),
			contract_reactivated: contractCancelled && targets.length > 0,
		},
	});
}

// ------------------------------------------------------------------ pausa / reanudación (§9.3.3)

/** Pausas no canceladas de un ítem. */
const pausesOfItem = (ctx: ChangeContext, itemId: string) =>
	(ctx.pauses ?? []).filter((pause) => pause.contract_item_id === itemId && pause.status !== 'cancelled');

/** Ajustes vivos ligados a un ítem (UPSELL/DOWNSELL con `related_item_id`): se pausan y reanudan con él. */
const liveAdjustmentsOf = (ctx: ChangeContext, item: ChangeItemRow, from: string) =>
	ctx.items.filter(
		(row) =>
			row.related_item_id === item.id &&
			DELTA_CATEGORIES.has(row.categoria ?? '') &&
			!row.churn_date &&
			!row.renewed_by_item_id &&
			(row.end_date ?? '9999-12-31') >= from
	);

/** Tramo `[start, end]` de una línea que cae en `[from, to]` (días), o null. */
const overlapOf = (line: ChangeInvoiceLineRow, from: string, to: string) => {
	if (!line.billing_period_end) return null;
	const start = line.billing_period_start ?? line.billing_period_end;
	const os = start > from ? start : from;
	const oe = line.billing_period_end < to ? line.billing_period_end : to;

	if (os > oe) return null;

	return { start, end: line.billing_period_end, os, oe, total: diffDays(start, line.billing_period_end) + 1, paused: diffDays(os, oe) + 1 };
};

/**
 * `pause` (§9.3.3): emitidas (no anuladas) con líneas de los ítems pausados en el tramo → decisión `keep | void` (default `void`), con lo
 * que `void` acredita (neto, días pausados × lo que queda sin NC de descuento). Las Por Emitir no piden decisión: pierden el tramo.
 */
export function pauseDecisionsRequired(ctx: ChangeContext, ranges: Map<string, { from: string; to: string }>): InvoiceDecisionRequired[] {
	const result: InvoiceDecisionRequired[] = [];

	for (const invoice of ctx.invoices.filter(isIssued)) {
		let amount = 0;

		for (const line of invoice.lines) {
			const range = line.contract_item_id ? ranges.get(line.contract_item_id) : undefined;
			const overlap = range ? overlapOf(line, range.from, range.to) : null;

			if (!overlap) continue;
			const remaining = line.subtotal > 0 ? Math.max(0, line.subtotal - num(line.previously_credited)) / line.subtotal : 1;

			amount += line.subtotal * (overlap.paused / overlap.total) * remaining;
		}
		amount = round2(amount);
		if (amount <= 0) continue;
		result.push({
			invoice_id: invoice.id,
			invoice_number: invoice.invoice_number,
			issue_date: invoice.issue_date,
			status_group: 'issued',
			amount_after_effective: amount,
			options: ['keep', 'void'],
			default: 'void',
			reason_hint: `Emitida ${invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`}: ${money(amount)} corresponden a días pausados; anular emite una NC por esos días, conservar no`,
		});
	}

	return result;
}

/**
 * Quita de las facturas el tramo pausado de un ítem: Por Emitir → línea fuera si todo su período cae en la pausa; si la pausa toca un
 * borde o queda dentro, prorrateo por días (el período se corta en el borde; en medio se conserva y baja el monto); consumo registrado se
 * conserva con aviso. Emitida con decisión `void` → NC por los días pausados (sobre lo que queda sin NC de descuento); `keep` → nada.
 */
function pauseItemInInvoices(p: Planner, item: ChangeItemRow, from: string, to: string) {
	for (const invoice of p.ctx.invoices) {
		const lines = invoice.lines.filter((line) => line.contract_item_id === item.id && overlapOf(line, from, to));

		if (!lines.length) continue;
		if (isEditablePending(invoice)) {
			if (p.skipPartial(invoice)) continue;
			for (const line of lines) {
				const overlap = overlapOf(line, from, to)!;

				if (overlap.paused >= overlap.total) {
					p.deleteLine(invoice, line);
					continue;
				}
				if (isConsumptionLine(line)) {
					p.warn(
						'consumption_line_kept',
						`La factura ${invoice.invoice_number ?? invoice.issue_date ?? invoice.id} lleva el consumo registrado de "${line.description ?? line.id}" (${line.quantity}): se conserva sin prorratear`
					);
					continue;
				}
				const kept = overlap.total - overlap.paused;
				const ratio = kept / overlap.total;
				const subtotal = round2(line.subtotal * ratio);
				const tax = round2((subtotal * invoice.tax_rate) / 100);

				p.updateLine(
					invoice,
					line,
					{
						quantity: line.quantity,
						unit_price: round6(line.unit_price * ratio),
						discount_pct: line.discount_pct,
						subtotal,
						tax_amount: tax,
						total: round2(subtotal + tax),
						// Pausa en un borde: el período se corta; en medio del período se conserva y solo baja el monto.
						...(overlap.os === overlap.start ? { billing_period_start: addDays(overlap.oe, 1) } : {}),
						...(overlap.oe === overlap.end ? { billing_period_end: addDays(overlap.os, -1) } : {}),
						description_suffix: ` (sin los días pausados del ${overlap.os} al ${overlap.oe}: ${kept}/${overlap.total} días)`,
					},
					'línea prorrateada por pausa'
				);
			}
		} else if (isIssued(invoice) && p.invoiceDecisions.get(invoice.id) === 'void') {
			const mirror = lines
				.map((line) => {
					const overlap = overlapOf(line, from, to)!;
					const remaining = line.subtotal > 0 ? Math.max(0, line.subtotal - num(line.previously_credited)) / line.subtotal : 1;

					return { line, ratio: (overlap.paused / overlap.total) * remaining, period_start: overlap.os };
				})
				.filter((entry) => entry.ratio > 0);
			const amount = round2(mirror.reduce((sum, entry) => sum + entry.line.subtotal * entry.ratio, 0));

			if (amount <= 0) continue;
			p.ops.push({
				kind: 'credit_note',
				mirrors: invoice,
				lines: mirror,
				note: `NC por pausa del servicio de "${item.product_name ?? 'Producto'}" (${from} a ${to}); factura original ${invoice.invoice_number ?? invoice.id}`,
			});
			p.creditNotes.push({
				mirrors_invoice_id: invoice.id,
				mirrors_invoice_number: invoice.invoice_number,
				total: round2(amount * (1 + invoice.tax_rate / 100)),
				currency: invoice.invoice_currency,
				fx: invoice.fx,
			});
		}
	}
}

/**
 * Corre el fin de un ítem `days` días (§9.3.3 `extend_term`): `update_item.end_date` + `adjusted` (el cierre mueve el fin del contrato si
 * es el más próximo, con bypass y evento). Días positivos → las Por Emitir del tramo nuevo con el generador (solo los días sin factura);
 * negativos → baja de las líneas desde el nuevo fin. Devuelve el ítem con el fin nuevo.
 */
function shiftItemEnd(p: Planner, item: ChangeItemRow, days: number): ChangeItemRow {
	const after = p.itemsAfter.find((row) => row.id === item.id)!;

	if (!days || !after.end_date) return after;
	const oldEnd = after.end_date;
	const newEnd = addDays(oldEnd, days);

	p.ops.push({ kind: 'update_item', item_id: item.id, set: { end_date: newEnd } });
	after.end_date = newEnd;
	p.adjusted.push(previewOf(after));
	p.touchRsm(days > 0 ? addDays(oldEnd, 1) : addDays(newEnd, 1));
	if (days < 0) p.removeItemFromInvoices(after, addDays(newEnd, 1), 'reanudación anticipada');

	return after;
}

/**
 * `pause { items?[], pause_start?, pause_end?, extend_term? }` (§9.3.3): por ítem (sin lista = todos los recurrentes vivos), `scope
 * service`. Fila en `contract_item_pauses` por ítem (y por sus ajustes vivos); Por Emitir del tramo sin sus líneas (prorrateo por días en los
 * bordes, vacía → Cancelada); emitidas que cubren el tramo → decisión `keep | void` (`invoice_decisions`, default `void`); RSM con devengo y
 * MRR 0 en el tramo (asset). `extend_term` con fin conocido corre el fin del ítem en el acto (pausa abierta: al reanudar). La fecha efectiva
 * es `pause_start`. Bloqueos: `item_already_paused`, `pause_overlaps`, `period_closed`, `invoice_decision_required`.
 */
/**
 * D3/MF-h (decisión de Domi 01-10): los ajustes vivos (UPSELL/DOWNSELL con `related_item_id`) terminan con su ítem original. Cuando el fin del
 * original cambia en la operación (extend_term al pausar o reanudar), el de cada ajuste vivo se lleva al mismo fin en el acto: los alineados
 * ya se corrieron los mismos días (no hay nada que hacer); uno desalineado (legado) se corre lo que falte, con su tramo facturado o quitado.
 */
function alignAdjustmentEnds(p: Planner, parentIds: Set<string>, restored: PreviewInvoice[]) {
	for (const child of p.itemsAfter) {
		if (!child.related_item_id || !parentIds.has(child.related_item_id) || !DELTA_CATEGORIES.has(child.categoria ?? '')) continue;
		if (child.churn_date || child.renewed_by_item_id || !child.end_date) continue;
		const parent = p.itemsAfter.find((row) => row.id === child.related_item_id);

		if (!parent?.end_date || parent.end_date === child.end_date || child.end_date < (child.start_date ?? '')) continue;
		const days = diffDays(child.end_date, parent.end_date);
		const oldEnd = child.end_date;
		const shifted = shiftItemEnd(p, child, days);

		if (days > 0) restored.push(...p.restoreItemBilling(shifted, addDays(oldEnd, 1), new Set()));
	}
}

export function planPause(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const pauseStart = req.change.pause_start ?? req.effective_date;
	const pauseEnd = req.change.pause_end ?? null;
	const extendTerm = req.change.extend_term === true;
	const p = new Planner(ctx, { ...req, effective_date: pauseStart }, 'pause');
	const refs = (req.change.items ?? []) as Array<{ item_id?: string }>;
	const targets: ChangeItemRow[] = [];
	const previews: PausePreview[] = [];
	let mrrDelta = 0;

	p.assertState();
	p.assertOpenPeriod(pauseStart, 'El inicio de la pausa');
	if (pauseEnd && pauseEnd < pauseStart) p.error('change.pause_end', 'El fin de la pausa no puede ser anterior a su inicio');
	if (refs.length) {
		for (const [index, ref] of refs.entries()) {
			const item = p.findItem(String(ref.item_id ?? ''), `change.items.${index}.item_id`);

			if (!item) continue;
			if (item.is_recurring === false) p.error(`change.items.${index}.item_id`, `"${item.product_name}" no es recurrente: no se pausa`);
			else if (p.assertRemovable(item)) targets.push(item);
		}
	} else {
		targets.push(
			...liveRecurring(ctx.items).filter(
				(item) => !(item.related_item_id && DELTA_CATEGORIES.has(item.categoria ?? '')) && (item.end_date ?? '9999-12-31') >= pauseStart
			)
		);
		if (!targets.length) p.error('change.items', 'El contrato no tiene ítems recurrentes vivos que pausar');
	}
	// Cada ítem con sus ajustes vivos (mismo tramo): el MRR del producto completo queda en 0.
	const withChildren = [...targets, ...targets.flatMap((item) => liveAdjustmentsOf(ctx, item, pauseStart))].filter(
		(item, index, list) => list.findIndex((row) => row.id === item.id) === index
	);
	const ranges = new Map<string, { from: string; to: string }>();

	p.extras.effective_date_suggestions = effectiveDateSuggestions(ctx, withChildren, pauseStart, 'pause');
	for (const item of withChildren) {
		const field = `change.items.${Math.max(0, targets.indexOf(item))}`;

		if (item.start_date && item.start_date > pauseStart) {
			p.error(`${field}.item_id`, `"${item.product_name}" empieza el ${item.start_date}: la pausa no puede empezar antes`);
			continue;
		}
		if (item.end_date && item.end_date < pauseStart) {
			p.error(`${field}.item_id`, `"${item.product_name}" terminó el ${item.end_date}: no hay servicio que pausar`);
			continue;
		}
		if (item.end_date && pauseEnd && pauseEnd > item.end_date) {
			p.error('change.pause_end', `La pausa termina después del fin de "${item.product_name}" (${item.end_date})`);
			continue;
		}
		const existing = pausesOfItem(ctx, item.id);
		const rangeEnd = pauseEnd ?? item.end_date ?? '9999-12-31';

		if (existing.some((pause) => pause.pause_end === null))
			p.block(
				'item_already_paused',
				`"${item.product_name}" ya está pausado (desde el ${existing.find((pause) => pause.pause_end === null)!.pause_start}, sin fin)`,
				'Reanúdalo (resume) antes de pausarlo de nuevo'
			);
		else if (existing.some((pause) => pause.pause_start <= rangeEnd && (pause.pause_end ?? '9999-12-31') >= pauseStart))
			p.block(
				'pause_overlaps',
				`La pausa de "${item.product_name}" se cruza con otra (${existing
					.filter((pause) => pause.pause_start <= rangeEnd && (pause.pause_end ?? '9999-12-31') >= pauseStart)
					.map((pause) => `${pause.pause_start} a ${pause.pause_end ?? 'sin fin'}`)
					.join(', ')})`,
				'Ajusta las fechas para que no se crucen'
			);
		ranges.set(item.id, { from: pauseStart, to: item.end_date && rangeEnd > item.end_date ? item.end_date : rangeEnd });
	}
	// Decisión por emitida que cubre el tramo (misma mecánica que contract_cancel, §9.3.1).
	const required = pauseDecisionsRequired(ctx, ranges);
	const byId = new Map(required.map((entry) => [entry.invoice_id, entry]));
	const sent = new Map<string, InvoiceDecisionAction>();

	for (const [index, decision] of (req.change.invoice_decisions ?? []).entries()) {
		const entry = byId.get(decision.invoice_id);

		if (!entry) p.error(`change.invoice_decisions.${index}.invoice_id`, 'La factura no está entre las emitidas que cubren la pausa');
		else if (!entry.options.includes(decision.action))
			p.error(`change.invoice_decisions.${index}.action`, 'Para una factura emitida la decisión es keep o void');
		else sent.set(decision.invoice_id, decision.action);
	}
	const missing = required.filter((entry) => !sent.has(entry.invoice_id));

	if (missing.length)
		p.block(
			'invoice_decision_required',
			`Decide qué hacer con ${missing.length === 1 ? 'la factura emitida' : 'las facturas emitidas'} ${missing
				.map((entry) => entry.invoice_number ?? `del ${entry.issue_date ?? entry.invoice_id}`)
				.join(', ')} que ${missing.length === 1 ? 'cubre' : 'cubren'} días pausados`,
			'Elige conservar (keep) o anular esos días con NC (void) en change.invoice_decisions'
		);
	for (const entry of required) p.invoiceDecisions.set(entry.invoice_id, sent.get(entry.invoice_id) ?? entry.default);
	p.assertNoUnified(new Set(ranges.keys()), pauseStart);
	const restored: PreviewInvoice[] = [];

	for (const item of withChildren) {
		const range = ranges.get(item.id);

		if (!range) continue;
		p.ops.push({
			kind: 'insert_pause',
			pause: {
				contract_item_id: item.id,
				pause_start: pauseStart,
				pause_end: pauseEnd,
				extend_term: extendTerm,
				status: pauseStart > ctx.today ? 'scheduled' : 'active',
				reason: req.reason?.trim() || null,
			},
		});
		p.pausesAfter.push({ contract_item_id: item.id, pause_start: pauseStart, pause_end: pauseEnd, status: 'active' });
		pauseItemInInvoices(p, item, range.from, range.to);
		const days = pauseEnd ? diffDays(pauseStart, pauseEnd) + 1 : null;
		let after = p.itemsAfter.find((row) => row.id === item.id)!;

		// Fin conocido + extend_term: el fin se corre en el acto (abierta: al reanudar) y el tramo nuevo se factura con el generador.
		if (extendTerm && days && item.end_date) {
			const oldEnd = item.end_date;

			after = shiftItemEnd(p, item, days);
			restored.push(...p.restoreItemBilling(after, addDays(oldEnd, 1), new Set()));
		}
		previews.push({
			item_id: item.id,
			product_name: item.product_name,
			pause_id: null,
			pause_start: pauseStart,
			pause_end_before: null,
			pause_end: pauseEnd,
			status: pauseStart > ctx.today ? 'scheduled' : 'active',
			extend_term: extendTerm,
			days_paused: days,
			end_date_before: item.end_date,
			end_date_after: after.end_date,
		});
		mrrDelta -= p.toContract(itemMonthly(item), item.currency, item.start_date ?? pauseStart);
	}
	if (extendTerm) alignAdjustmentEnds(p, new Set(targets.map((item) => item.id)), restored);
	p.addRestoredInvoices(restored);
	p.closeHeaders(`Pausa del servicio desde el ${pauseStart}`);
	p.touchRsm(pauseStart);
	if (pauseEnd === null && extendTerm)
		p.warn('extend_term_on_resume', 'La pausa no tiene fin: el plazo se extiende en los días pausados al reanudar');
	p.mrrDelta = round2(mrrDelta);
	p.extras.pauses = previews;
	p.extras.invoice_decisions_required = required.map((entry) => ({ ...entry, action: p.invoiceDecisions.get(entry.invoice_id) ?? entry.default }));
	const names = targets.map((item) => item.product_name).join(', ');

	return p.finish({
		type: 'PAUSE',
		subtype: pauseEnd ? 'fixed' : 'open',
		title: 'Pausa del servicio',
		description: `Se pausó ${names} desde el ${pauseStart}${pauseEnd ? ` hasta el ${pauseEnd}` : ' hasta reanudar'}${
			extendTerm ? ' (extiende el plazo)' : ''
		}: MRR ${ctx.contract.contract_currency} ${money(mrrDelta)}`,
		amount_delta: round2(mrrDelta),
		items_affected: withChildren.filter((item) => ranges.has(item.id)).map((item) => item.id),
		metadata: {
			pause_start: pauseStart,
			pause_end: pauseEnd,
			extend_term: extendTerm,
			pauses: previews,
			invoice_decisions: required.map((entry) => ({
				invoice_id: entry.invoice_id,
				invoice_number: entry.invoice_number,
				action: p.invoiceDecisions.get(entry.invoice_id) ?? entry.default,
				defaulted: !sent.has(entry.invoice_id),
				amount_after_effective: entry.amount_after_effective,
			})),
		},
	});
}

/**
 * `resume { items?[], resume_date? }` (§9.3.3): cierra la pausa vigente o futura de cada ítem (sin lista = todos los pausados):
 * `pause_end = resume_date − 1` (`ended`; una pausa que aún no empezaba queda `cancelled`), rehace las Por Emitir desde la reanudación
 * (solo los días sin factura, F1/F3) y con `extend_term` corre el fin del ítem en los días pausados (descontando lo ya corrido al pausar
 * con fin conocido). La fecha efectiva es `resume_date`. Bloqueos: `not_paused`, `period_closed`.
 */
export function planResume(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const resumeDate = req.change.resume_date ?? req.effective_date;
	const p = new Planner(ctx, { ...req, effective_date: resumeDate }, 'resume');
	const refs = (req.change.items ?? []) as Array<{ item_id?: string }>;
	const lastPaused = addDays(resumeDate, -1);
	const openPause = (itemId: string) =>
		pausesOfItem(ctx, itemId).find((pause) => pause.status !== 'ended' && (pause.pause_end === null || pause.pause_end >= resumeDate)) ?? null;
	const targets: Array<{ item: ChangeItemRow; pause: ItemPauseRow }> = [];
	const previews: PausePreview[] = [];
	const restored: PreviewInvoice[] = [];
	let mrrDelta = 0;

	p.assertState();
	p.assertOpenPeriod(resumeDate, 'La reanudación');
	const add = (item: ChangeItemRow) => {
		const pause = openPause(item.id);

		if (pause && !targets.some((entry) => entry.item.id === item.id)) targets.push({ item, pause });

		return pause;
	};

	if (refs.length) {
		for (const [index, ref] of refs.entries()) {
			const item = p.findItem(String(ref.item_id ?? ''), `change.items.${index}.item_id`);

			if (!item) continue;
			if (!add(item)) p.block('not_paused', `"${item.product_name}" no tiene una pausa vigente o futura que cerrar al ${resumeDate}`);
			for (const child of liveAdjustmentsOf(ctx, item, resumeDate)) add(child);
		}
	} else {
		for (const item of ctx.items) add(item);
		if (!targets.length)
			p.block('not_paused', 'El contrato no tiene ítems con una pausa vigente o futura', 'Pausa primero (change.type = pause)');
	}
	for (const { item, pause } of targets) {
		const cancelled = pause.pause_start > lastPaused;
		const days = cancelled ? 0 : diffDays(pause.pause_start, lastPaused) + 1;
		// Con fin conocido y extend_term el fin ya se corrió al pausar: aquí solo la diferencia (reanudar antes la devuelve).
		const shifted = pause.extend_term && pause.pause_end ? diffDays(pause.pause_start, pause.pause_end) + 1 : 0;
		const delta = pause.extend_term ? days - shifted : 0;

		p.ops.push({
			kind: 'update_pause',
			id: pause.id,
			set: { pause_end: cancelled ? pause.pause_end : lastPaused, status: cancelled ? 'cancelled' : 'ended' },
		});
		const afterPause = p.pausesAfter.find(
			(row) => row.contract_item_id === item.id && row.pause_start === pause.pause_start && row.status !== 'cancelled'
		);

		if (afterPause) {
			afterPause.status = cancelled ? 'cancelled' : 'ended';
			if (!cancelled) afterPause.pause_end = lastPaused;
		}
		if (cancelled) p.warn('pause_cancelled', `La pausa de "${item.product_name}" aún no empezaba (${pause.pause_start}): queda cancelada`);
		const after = shiftItemEnd(p, item, delta);

		// Por Emitir desde la reanudación (los días que ninguna factura cubre: los que la pausa quitó y el tramo extendido).
		restored.push(...p.restoreItemBilling(after, resumeDate, new Set()));
		previews.push({
			item_id: item.id,
			product_name: item.product_name,
			pause_id: pause.id,
			pause_start: pause.pause_start,
			pause_end_before: pause.pause_end,
			pause_end: cancelled ? pause.pause_end : lastPaused,
			status: cancelled ? 'cancelled' : 'ended',
			extend_term: pause.extend_term,
			days_paused: days,
			end_date_before: item.end_date,
			end_date_after: after.end_date,
		});
		if (isItemPausedOn(ctx.pauses, item.id, resumeDate) || pause.pause_start <= resumeDate)
			mrrDelta += p.toContract(itemMonthly(item), item.currency, item.start_date ?? resumeDate);
	}
	if (targets.some((entry) => entry.pause.extend_term))
		alignAdjustmentEnds(p, new Set(targets.filter((entry) => !entry.item.related_item_id).map((entry) => entry.item.id)), restored);
	p.addRestoredInvoices(restored);
	p.closeHeaders(`Reanudación del servicio desde el ${resumeDate}`);
	p.touchRsm(resumeDate);
	p.mrrDelta = round2(mrrDelta);
	p.extras.pauses = previews;
	const names = targets.filter((entry) => !entry.item.related_item_id).map((entry) => entry.item.product_name);

	return p.finish({
		type: 'RESUME',
		subtype: targets.some((entry) => entry.pause.extend_term) ? 'extend_term' : null,
		title: 'Reanudación del servicio',
		description: `Se reanudó ${(names.length ? names : targets.map((entry) => entry.item.product_name)).join(', ')} desde el ${resumeDate}: MRR ${
			ctx.contract.contract_currency
		} +${money(mrrDelta)}`,
		amount_delta: round2(mrrDelta),
		items_affected: targets.map((entry) => entry.item.id),
		metadata: { resume_date: resumeDate, pauses: previews },
	});
}

/** Campos que corrige `item_update` ("Corregir un dato mal cargado", §9.2 / F4). */
export const ITEM_CORRECTION_FIELDS = [
	'account',
	'product_name',
	'item_type',
	'quantity',
	'unit_price',
	'price_entry_mode',
	'discount_value',
	'start_date',
	'end_date',
] as const;
export type ItemCorrectionField = (typeof ITEM_CORRECTION_FIELDS)[number];
/** Campos que cambian el valor del ítem: reescriben las Por Emitir, reconstruyen el devengo y piden el período del mes abierto. */
const COMMERCIAL_CORRECTION_FIELDS = new Set<ItemCorrectionField>(['quantity', 'unit_price', 'price_entry_mode', 'discount_value']);
export const CORRECTION_FIELD_LABELS: Record<ItemCorrectionField, string> = {
	account: 'cuenta',
	product_name: 'glosa',
	item_type: 'tipo',
	quantity: 'cantidad',
	unit_price: 'precio',
	price_entry_mode: 'precio ingresado',
	discount_value: 'descuento',
	start_date: 'fecha de inicio',
	end_date: 'fecha de fin',
};
export const CORRECTION_NEXT_STEP = 'Usa "Cambió el precio o la cantidad" para cambiar el acuerdo desde una fecha';

/** Valores corregidos de una línea (cantidad, unitario del período, descuento, neto y desglose con el descuento puntual). */
interface LineCorrection {
	quantity: number;
	unit_price: number;
	discount_pct: number;
	subtotal: number;
	pricing_breakdown: PricedSubline[] | null;
}

/** Valores comerciales del ítem antes y después de la corrección (unitario mensual, descuento %). */
interface CorrectionValues {
	quantity: number;
	unit: number;
	pct: number;
	quantity_changed: boolean;
	unit_changed: boolean;
	pct_given: boolean;
}

/**
 * La línea de un período del ítem con los valores corregidos: cantidad nueva (la registrada si es de consumo), unitario del período
 * escalado al unitario nuevo (conserva el prorrateo de la línea), descuento del ítem y, si la línea tiene descuento puntual (spec
 * facturas §3.4), ese descuento sobre el neto nuevo (% o monto, como se ingresó) con el porcentaje efectivo combinado.
 */
export function correctedLine(
	line: ChangeInvoiceLineRow,
	before: Pick<CorrectionValues, 'unit'>,
	after: CorrectionValues,
	anchor: number
): LineCorrection {
	const quantity = isConsumptionLine(line) || !after.quantity_changed ? num(line.quantity) : after.quantity;
	const unit = !after.unit_changed
		? num(line.unit_price)
		: before.unit > 0
			? round6((num(line.unit_price) * after.unit) / before.unit)
			: round6(after.unit * monthsBetween(line.billing_period_start ?? '', line.billing_period_end ?? '', anchor));
	const oneOff = oneOffOf(line.pricing_breakdown);
	const basePct = after.pct_given ? after.pct : num(oneOff?.base_discount_pct ?? line.discount_pct);
	const gross = quantity * unit;
	const base = round2(gross * (1 - basePct / 100));

	if (!oneOff) return { quantity, unit_price: unit, discount_pct: round6(basePct), subtotal: base, pricing_breakdown: null };
	const { total: _total, ...subline } = oneOff;
	const amount =
		subline.one_off_type === 'pct' && subline.one_off_value !== undefined && subline.one_off_value !== null
			? round2((base * num(subline.one_off_value)) / 100)
			: Math.abs(num(_total));
	const subtotal = round2(base - amount);

	return {
		quantity,
		unit_price: unit,
		discount_pct: gross > 0 ? round6((1 - subtotal / gross) * 100) : round6(basePct),
		subtotal,
		pricing_breakdown: [...(withoutOneOff(line.pricing_breakdown) ?? []), { ...subline, amount: -amount }],
	};
}

/** Reparte `total` en `n` partes que suman exacto (redondeo telescópico: parte k = r(total·k/n) − r(total·(k−1)/n)). */
export const telescopicShares = (total: number, n: number): number[] =>
	Array.from({ length: n }, (_, index) => round2(round2((total * (index + 1)) / n) - round2((total * index) / n)));

/** Diferencia de lo emitido de un ítem corregido y cómo se reparte (preview de `item_update`). */
export interface IssuedDifferencePreview {
	item_id: string;
	product_name: string | null;
	currency: string | null;
	/** Σ (lo que debió emitirse con los valores corregidos − lo emitido), en la moneda del ítem. */
	amount: number;
	issued_invoices: Array<{
		invoice_id: string;
		invoice_number: string | null;
		issue_date: string | null;
		issued: number;
		expected: number;
		difference: number;
	}>;
	distributed_over: Array<{ invoice_id: string; invoice_number: string | null; issue_date: string | null; amount: number }>;
}

const invoiceName = (invoice: Pick<ChangeInvoiceRow, 'invoice_number' | 'issue_date' | 'id'>) =>
	invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`;

/** "Ya existe la factura F-0123 emitida por este ítem: la diferencia de USD 120,00 se distribuye entre las 3 facturas por emitir. …" */
export function issuedDifferenceSentence(
	difference: Pick<IssuedDifferencePreview, 'amount' | 'currency' | 'issued_invoices' | 'distributed_over'>,
	subject = 'este ítem'
) {
	const numbers = difference.issued_invoices.map((row) => row.invoice_number ?? `del ${row.issue_date ?? ''}`);
	const shown =
		numbers.length > 3
			? `${numbers.slice(0, 3).join(', ')} y ${numbers.length - 3} más`
			: numbers.length > 1
				? `${numbers.slice(0, -1).join(', ')} y ${numbers.at(-1)}`
				: numbers[0];
	const pending = difference.distributed_over.length;

	return `${numbers.length === 1 ? `Ya existe la factura ${shown} emitida` : `Ya existen las facturas ${shown} emitidas`} por ${subject}: la diferencia de ${
		difference.currency ? `${difference.currency} ` : ''
	}${money(difference.amount)} se distribuye entre ${pending === 1 ? 'la factura por emitir' : `las ${pending} facturas por emitir`}. Si lo que quieres es cambiar el acuerdo desde una fecha, usa Cambió el precio o la cantidad`;
}

/**
 * `item_update` = "Corregir un dato mal cargado" (§9.2, F4; decisión de Domi 01-10, el "editar ítem" de la app vieja). Es una
 * **corrección**, no una modificación: el ítem se reescribe en su lugar (sin ítem espejo, sin UPSELL/DOWNSELL, misma `categoria` y
 * `booking_date`). Campos: `account`, `product_name` (glosa del ítem), `item_type`, `quantity`, `unit_price`, `price_entry_mode`,
 * `discount_value` (%).
 * - Datos (cuenta, glosa, tipo): sin precios ni devengo; las Por Emitir del ítem con glosa generada se regeneran (aviso
 *   `pending_descriptions_updated`); aviso `possible_duplicate` (mismo producto y cuenta con el mismo inicio).
 * - Valor (cantidad, precio, descuento; un ítem por cambio, sin modelo de precio ni espejos de baja): el mes de la fecha efectiva debe
 *   estar abierto (`period_closed`); `monthly_price`/`final_price`/`total_value` con `itemPricing` + `pricingFields`; devengo
 *   reconstruido desde el primer mes del contrato. Las Por Emitir del ítem se reescriben con los valores corregidos respetando lo hecho
 *   a mano (línea editada, consumo registrado, glosa escrita a mano, descuento puntual, tasa fijada por factura; aviso
 *   `correction_overrides_preserved`). Las emitidas no se tocan: la diferencia entre lo emitido y lo que debió emitirse se reparte
 *   (telescópico) entre las Por Emitir del ítem como ajuste con su motivo en `invoice_adjustments` (`correction`); `issued_difference`
 *   y aviso `issued_difference_distributed`. Sin Por Emitir donde repartir → `no_pending_invoices_for_correction`.
 * - Fecha de inicio (`start_date`, caso CTR-2026-191, decisión 07-10; un ítem por cambio, sin valor en el mismo paso): reglas en
 *   `startCorrectionSet` (recurrente, ≤ fin, ciclo propio/del contrato, mes abierto) y facturas en `moveItemStartInvoices` (bloqueo
 *   `issued_invoice_before_start` si una emitida vigente cobra antes del nuevo inicio; Por Emitir anteriores quitadas o canceladas; el
 *   primer período prorrateado como al crear; al adelantar, se generan las Por Emitir del tramo que falta). `term_months`, `price` y
 *   `final_price` siguen a los meses nuevos; devengo reconstruido desde el inicio más temprano; evento con `subtype: 'start'`.
 * - Fecha de fin (`end_date`, caso S02762, decisión 07-10: el prorrateo solo va en el primer mes; un ítem por cambio, sin inicio ni valor en el
 *   mismo paso): reglas en `endCorrectionSet` y facturas en `moveItemEndInvoices` (bloqueo `issued_invoice_after_end` si una emitida vigente
 *   cobra después del nuevo fin; Por Emitir posteriores quitadas o canceladas; la del nuevo fin rehecha hasta él; al alargar, se generan
 *   los períodos que faltan). Los ajustes vivos que terminaban con el ítem lo siguen (`aligned_adjustments`). Sugerencia: `cycleAlignedEnd`
 *   (`end-off-cycle.ts`). Evento con `subtype: 'end'`.
 * Bloqueo `item_not_found`. Evento `ITEM_CORRECTED` con `metadata.items[{ item_id, product_name, changes[{ field, before, after }] }]`.
 */
export function planItemUpdate(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	// Corregir el modelo de precio mal cargado (Bolivia 13-11): camino propio, el ítem se reescribe desde su inicio.
	if (((req.change.items ?? []) as Array<Record<string, unknown>>).some((ref) => 'price' in ref)) return planPriceModelCorrection(ctx, req);
	// Corregir la cantidad de una baja ya registrada (S07212, 16-11): camino propio, con lo cobrado de más en lo emitido.
	if (
		((req.change.items ?? []) as Array<Record<string, unknown>>).some(
			(ref) => 'quantity' in ref && ctx.items.find((row) => row.id === ref.item_id)?.categoria === 'DOWNSELL'
		)
	)
		return planDownsellRecordCorrection(ctx, req);
	const p = new Planner(ctx, req, 'item_update');
	const refs = (req.change.items ?? []) as Array<Record<string, unknown>>;
	const seen = new Set<string>();
	const entries: Array<{
		item: ChangeItemRow;
		field: string;
		changes: ItemCorrectionChange[];
		set: ItemUpdateSet;
		values: CorrectionValues | null;
		start: string | null;
		end: string | null;
	}> = [];
	const anchor = anchorDayOf(ctx.contract, ctx.items);

	p.assertState();
	for (const [index, ref] of refs.entries()) {
		const field = `change.items.${index}`;
		const itemId = String(ref.item_id ?? '');

		if (!ITEM_CORRECTION_FIELDS.some((name) => name in ref)) {
			p.error(
				field,
				'Indica al menos un dato a corregir del ítem (cuenta, glosa, tipo, cantidad, precio, descuento, fecha de inicio o de fin)'
			);
			continue;
		}
		if (seen.has(itemId)) {
			p.error(`${field}.item_id`, 'El ítem está repetido en el cambio');
			continue;
		}
		seen.add(itemId);
		const item = ctx.items.find((row) => row.id === itemId);

		if (!item) {
			p.block('item_not_found', `El ítem ${itemId} no pertenece al contrato`, 'Recarga el contrato y elige el ítem de nuevo');
			continue;
		}
		const parsed = parseCorrection(p, item, ref, field);

		if (!parsed) continue;
		if (!parsed.changes.length) {
			p.error(field, `"${item.product_name}" ya tiene esos datos: no hay nada que corregir`);
			continue;
		}
		entries.push({ item, field, ...parsed });
	}
	const commercial = entries.filter((entry) => entry.values);
	const moves = entries.filter((entry) => entry.start);
	const ends = entries.filter((entry) => entry.end);

	if (commercial.length > 1) p.error('change.items', 'Corrige la cantidad, el precio o el descuento de un ítem a la vez');
	// Fecha de fin (caso S02762, 07-10): un ítem por cambio, sola o con datos (cuenta, glosa, tipo); nunca con el valor. Desde el 22-10
	// (Domi, caso CTR-2026-164) puede ir junto a la fecha de inicio del MISMO ítem: se mueven las dos en un solo cambio.
	if (ends.length && (ends.length > 1 || commercial.length || moves.some((move) => move !== ends[0])))
		p.error('change.items', 'Corrige la fecha de fin de un ítem a la vez, sin cambiar en el mismo paso la cantidad, el precio o el descuento');
	// Fecha de inicio (CTR-2026-191): un ítem por cambio y sola o con datos (cuenta, glosa, tipo), nunca junto al valor.
	else if (moves.length > 1 || (moves.length && commercial.length))
		p.error('change.items', 'Corrige la fecha de inicio de un ítem a la vez, sin cambiar en el mismo paso la cantidad, el precio o el descuento');
	else {
		for (const entry of moves) {
			const extra = startCorrectionSet(p, entry.item, entry.start!, entry.field, anchor, entry.end ?? null);

			if (extra) Object.assign(entry.set, extra);
		}
		for (const entry of ends) {
			if (!entry.end) continue;
			// Con el inicio corregido en el mismo cambio, el plazo y el valor del fin se calculan desde el inicio nuevo.
			const item = entry.start ? { ...entry.item, start_date: entry.start } : entry.item;
			const extra = endCorrectionSet(p, item, entry.end, entry.field, anchor);

			if (extra) Object.assign(entry.set, extra);
		}
	}
	for (const entry of entries) {
		p.ops.push({ kind: 'update_item', item_id: entry.item.id, set: entry.set });
		const row = p.itemsAfter.find((candidate) => candidate.id === entry.item.id)!;

		Object.assign(row, entry.set);
		if (entry.values || entry.set.start_date || entry.set.end_date) p.adjusted.push(previewOf(row));
	}
	// El duplicado se mira contra los ítems ya con las cuentas nuevas (dos ítems del cambio pueden chocar entre sí), salvo los que se mueven
	// juntos desde la misma cuenta (el producto completo con sus ajustes y renovaciones: ya eran un solo producto).
	const accountOf = new Map(
		entries
			.filter((entry) => entry.changes.some((change) => change.field === 'account'))
			.map((entry) => [entry.item.id, { before: entry.item.account?.trim() || null, after: entry.set.account ?? null }])
	);

	for (const [itemId, account] of accountOf) {
		const item = ctx.items.find((row) => row.id === itemId)!;

		warnPossibleDuplicate(
			p,
			p.itemsAfter.filter(
				(row) => accountOf.get(row.id)?.before !== account.before || accountOf.get(row.id)?.after !== account.after || row.id === itemId
			),
			{ id: itemId, product_id: item.product_id, product_name: item.product_name, account: account.after, start_date: item.start_date }
		);
	}
	let issuedDifference: IssuedDifferencePreview | null = null;
	const preserved: string[] = [];

	for (const entry of commercial.slice(0, 1)) {
		p.assertOpenPeriod(month(p.effective), 'El mes de la corrección');
		issuedDifference = correctItemInvoices(
			p,
			entry.item,
			entry.values!,
			anchor,
			preserved,
			entries.length === 1 ? 'este ítem' : `"${entry.item.product_name}"`
		);
		// Corrección: el devengo del contrato se reconstruye completo (desde el primer mes; los cerrados se saltan).
		const first = ctx.items
			.map((item) => item.start_date)
			.filter((date): date is string => Boolean(date))
			.sort()[0];

		p.touchRsm(first ?? entry.item.start_date ?? p.effective);
	}
	for (const entry of moves.filter((candidate) => candidate.set.start_date)) {
		const row = p.itemsAfter.find((candidate) => candidate.id === entry.item.id)!;
		const start = entry.set.start_date!;

		moveItemStartInvoices(p, entry.item, row, anchor);
		// El devengo se reconstruye desde el mes del inicio más temprano (antes o después de corregirlo).
		p.touchRsm(start < entry.item.start_date! ? start : entry.item.start_date!);
		warnPossibleDuplicate(p, p.itemsAfter, {
			id: row.id,
			product_id: row.product_id,
			product_name: row.product_name,
			account: row.account?.trim() || null,
			start_date: start,
		});
	}
	const alignedAdjustments: Array<{ item_id: string; product_name: string | null }> = [];

	for (const entry of ends.filter((candidate) => candidate.set.end_date)) {
		const row = p.itemsAfter.find((candidate) => candidate.id === entry.item.id)!;

		moveItemEndInvoices(p, entry.item, row, anchor);
		// D3/MF-h: los ajustes vivos que terminaban con el ítem siguen terminando con él (mismo fin corregido, con sus facturas).
		alignedAdjustments.push(...correctAdjustmentEnds(p, entry.item, entry.set.end_date!, anchor));
		// El valor del ítem cambia con sus meses: el devengo se reconstruye desde su inicio.
		p.touchRsm(entry.item.start_date ?? p.effective);
	}
	p.closeHeaders('Corrección de un dato mal cargado');
	if (preserved.length)
		p.warn('correction_overrides_preserved', `Se respetan los ajustes hechos en las facturas por emitir: ${[...new Set(preserved)].join('; ')}`);
	// La glosa se regenera si cambió un dato o el valor; mover solo el inicio no cambia la glosa de las Por Emitir que quedan.
	const changedIds = new Set(
		entries
			.filter((entry) => entry.changes.some((change) => change.field !== 'start_date' && change.field !== 'end_date'))
			.map((entry) => entry.item.id)
	);
	const lineIds = ctx.invoices
		.filter((invoice) => isEditablePending(invoice) && !hasErpDraft(invoice))
		.flatMap((invoice) => {
			const visible = new Set(invoice.lines.map((line) => line.visible_line_id).filter(Boolean));

			return invoice.lines.filter(
				(line) =>
					line.contract_item_id !== null &&
					changedIds.has(line.contract_item_id) &&
					line.description_locked !== true &&
					line.quantity_source !== 'manual' &&
					!visible.has(line.id)
			);
		})
		.map((line) => line.id);

	if (lineIds.length) {
		p.ops.push({ kind: 'regenerate_descriptions', line_ids: lineIds });
		p.warn(
			'pending_descriptions_updated',
			`${lineIds.length} ${lineIds.length === 1 ? 'línea' : 'líneas'} de facturas Por Emitir ${
				lineIds.length === 1 ? 'toma' : 'toman'
			} los datos corregidos en su descripción (las escritas a mano y las emitidas no se tocan)`
		);
	}
	p.extras.items_after = entries.map((entry) => ({
		item_id: entry.item.id,
		product_name: entry.set.product_name ?? entry.item.product_name,
		account_before: entry.item.account?.trim() || null,
		account: 'account' in entry.set ? (entry.set.account ?? null) : entry.item.account?.trim() || null,
		changes: entry.changes,
	}));
	if (issuedDifference) p.extras.issued_difference = issuedDifference;
	const describe = (entry: (typeof entries)[number]) =>
		`"${entry.item.product_name}": ${entry.changes.map((change) => `${CORRECTION_FIELD_LABELS[change.field]} ${correctionValueText(change.field, change.before)} → ${correctionValueText(change.field, change.after)}`).join(' · ')}`;

	return p.finish({
		type: 'ITEM_CORRECTED',
		subtype: commercial.length ? 'value' : moves.length ? 'start' : ends.length ? 'end' : 'data',
		title: 'Dato corregido',
		description: `${entries.map(describe).join('; ')}${
			alignedAdjustments.length ? ` (y ${alignedAdjustments.length === 1 ? 'su ajuste' : `sus ${alignedAdjustments.length} ajustes`})` : ''
		}`,
		amount_delta: 0,
		items_affected: [...entries.map((entry) => entry.item.id), ...alignedAdjustments.map((entry) => entry.item_id)],
		metadata: {
			items: entries.map((entry) => ({ item_id: entry.item.id, product_name: entry.item.product_name, changes: entry.changes })),
			...(alignedAdjustments.length ? { aligned_adjustments: alignedAdjustments } : {}),
			pending_descriptions_updated: lineIds.length,
			...(issuedDifference ? { issued_difference: issuedDifference } : {}),
			...(preserved.length ? { preserved: [...new Set(preserved)] } : {}),
		},
	});
}

/**
 * `item_update` con `quantity` sobre el **registro de una baja** (categoría DOWNSELL; caso S07212, 16-11: se registró 1 licencia de baja y
 * eran 15). Es una corrección: el registro se reescribe en su lugar (misma fecha de inicio, mismo `booking_date`), el producto queda con
 * la cantidad correcta desde la fecha real de la baja y el devengo se reconstruye desde ese mes (`period_closed` si está cerrado). Solo
 * la cantidad, un registro por cambio, y solo en bajas de cantidad (el unitario del registro es el neto del ítem madre): una rebaja de
 * precio no se corrige así. Las Por Emitir del producto desde la baja pasan a la cantidad corregida. Si la baja corregida es mayor y ya
 * hay facturas emitidas con la baja anterior, lo cobrado de más se compensa en las próximas facturas con
 * `issued_overcharge: compensate_next` (`compensateIssuedOvercharge`); sin ese modo bloquea `issued_after_effective_date`. Si es menor y
 * hay emitidas, bloquea `issued_undercharge` (el aumento se registra como tal y factura su diferencia). Evento `ITEM_CORRECTED` subtipo
 * `downsell_quantity`.
 */
function planDownsellRecordCorrection(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'item_update');
	const refs = (req.change.items ?? []) as Array<Record<string, unknown>>;
	const field = 'change.items.0';
	const ref = refs[0] ?? {};
	const compensations: IssuedCompensationPreview[] = [];
	let summary: Record<string, unknown> = {};
	let changes: ItemCorrectionChange[] = [];
	let lineIds: string[] = [];

	p.assertState();
	if (refs.length !== 1) p.error('change.items', 'Corrige una baja a la vez');
	if (ITEM_CORRECTION_FIELDS.some((name) => name in ref && name !== 'quantity'))
		p.error(field, 'En el registro de una baja solo se corrige la cantidad que se dio de baja');
	const record = p.findItem(String(ref.item_id ?? ''), `${field}.item_id`);
	const parent = record?.related_item_id ? (ctx.items.find((row) => row.id === record.related_item_id) ?? null) : null;
	const quantity = typeof ref.quantity === 'number' && Number.isFinite(ref.quantity) ? ref.quantity : null;
	const name = parent?.product_name ?? record?.product_name ?? 'Producto';

	if (quantity === null || quantity <= 0) p.error(`${field}.quantity`, 'La cantidad dada de baja debe ser mayor que 0');
	if (record && !parent) p.error(`${field}.item_id`, `"${name}" es una baja sin su ítem de origen: no se corrige así`);
	if (record && parent && quantity !== null && quantity > 0 && !p.errors.length) {
		const quantityBefore = num(record.quantity);
		const unit = num(record.unit_price ?? num(record.annual_unit_price) / 12);
		const parentUnit = num(parent.unit_price ?? num(parent.annual_unit_price) / 12);
		const parentPct = parent.discount_type === 'Porcentaje' ? num(parent.discount_value) : 0;
		const spec = priceSpecFromRow(parent.raw);
		const start = record.start_date;
		const end = record.end_date;
		const group = start ? buildItemGroups(ctx.items, start).find((row) => row.item_ids.includes(parent.id)) : undefined;
		const groupQuantity = group ? num(group.quantity) - (quantity - quantityBefore) : 0;

		if (quantity === quantityBefore) p.error(`${field}.quantity`, `La baja de "${name}" ya tiene esa cantidad: no hay nada que corregir`);
		else if (!start || !end || parent.is_recurring === false || parent.churn_date || record.churn_date)
			p.error(`${field}.item_id`, `La baja de "${name}" no se corrige así: el producto no está vigente o la baja no tiene fechas`);
		else if (spec && !isStandardFixed(spec))
			p.error(`${field}.item_id`, `"${name}" tiene modelo de precio (${spec.model}): su baja no se corrige así`);
		else if (Math.abs(Math.abs(unit) - parentUnit * (1 - parentPct / 100)) > 1e-4)
			p.error(
				`${field}.item_id`,
				`La baja de "${name}" es una rebaja de precio, no de cantidad: su valor no se corrige; registra el cambio con "Cambió el precio o la cantidad"`
			);
		else if (!group || groupQuantity <= 0)
			p.error(`${field}.quantity`, `Con ${quantity} de baja "${name}" queda sin unidades: para quitar el producto usa la baja del producto`);
		else {
			const anchor = anchorOfItem(parent, anchorDayOf(ctx.contract, ctx.items));
			const groupIds = new Set(group.item_ids);
			const monthlyDelta = round2((quantity - quantityBefore) * unit);
			const finalPrice = round2(quantity * unit * monthsBetween(start, end, anchor));
			const derived = pricingFields(
				{
					unit_price: unit,
					annual_unit_price: null,
					price_entry_mode: 'monthly',
					quantity,
					billing_frequency: record.billing_frequency,
					is_recurring: true,
					final_price: finalPrice,
					term_months: record.term_months,
					discount_type: null,
					discount_value: 0,
					categoria: 'DOWNSELL',
				},
				'contract_items'
			);
			const set: ItemUpdateSet = {
				quantity,
				price: finalPrice,
				final_price: finalPrice,
				annual_price: derived.annual_price,
				monthly_price: derived.monthly_price,
				billing_period_price: derived.billing_period_price,
			};
			const row = p.itemsAfter.find((candidate) => candidate.id === record.id)!;
			const issuedUntil = issuedFrontierOf(ctx, parent.id);
			const overIssued = Boolean(issuedUntil) && start <= issuedUntil!;
			const input: CompensationInput = {
				item: parent,
				groupIds,
				start,
				monthly_delta: monthlyDelta,
				quantity_delta: quantity - quantityBefore,
				anchor,
			};

			changes = [{ field: 'quantity', before: quantityBefore, after: quantity }];
			p.assertOpenPeriod(start, `El inicio de la baja de "${name}"`);
			p.ops.push({ kind: 'update_item', item_id: record.id, set });
			Object.assign(row, set);
			p.adjusted.push(previewOf(row));
			p.touchRsm(start);
			// Unificadas: cuentan desde lo que falta emitir (lo emitido solo se mide).
			p.assertNoUnified(groupIds, overIssued ? addDays(issuedUntil!, 1) : start);
			// Por Emitir del producto desde la baja: la línea del ítem madre pasa a la cantidad corregida (mismo unitario y descuento).
			for (const invoice of ctx.invoices.filter(isEditablePending)) {
				const lines = invoice.lines.filter((line) => line.contract_item_id === parent.id && (line.billing_period_start ?? '') >= start);

				if (!lines.length || p.skipPartial(invoice)) continue;
				for (const line of lines) {
					if (isConsumptionLine(line)) {
						p.warn(
							'consumption_quantity_kept',
							`La factura ${invoiceName(invoice)} conserva el consumo registrado de "${name}" (${num(line.quantity)})`
						);
						continue;
					}
					const months = monthsBetween(line.billing_period_start!, line.billing_period_end!, anchor);
					const subtotal = Math.max(0, round2(line.subtotal + round2(monthlyDelta * months)));
					const tax = round2((subtotal * invoice.tax_rate) / 100);

					p.updateLine(
						invoice,
						line,
						{
							quantity: round6(num(line.quantity) - (quantity - quantityBefore)),
							unit_price: num(line.unit_price),
							discount_pct: num(line.discount_pct),
							subtotal,
							tax_amount: tax,
							total: round2(subtotal + tax),
						},
						'línea neta con la baja corregida'
					);
				}
			}
			if (overIssued) {
				if (monthlyDelta > 0) {
					p.block(
						'issued_undercharge',
						`"${name}" ya está facturado hasta el ${issuedUntil} con una baja mayor que la corregida: lo emitido cobró de menos`,
						'Registra el aumento con "Cambió el precio o la cantidad": la diferencia de lo ya emitido se factura sola'
					);
				} else {
					const compensate = req.change.issued_overcharge === 'compensate_next';
					const result = compensateIssuedOvercharge(p, input, !compensate);

					if (result) {
						p.extras.issued_compensation_available = true;
						if (compensate) compensations.push(result);
						else
							p.block(
								'issued_after_effective_date',
								`"${name}" ya está facturado en firme hasta el ${issuedUntil} con la baja anterior: se cobraron de más ${result.currency ?? ''} ${money(result.amount)}`,
								'Elige compensar lo cobrado de más en las próximas facturas, o corrige lo emitido con nota de crédito'
							);
					}
				}
			}
			p.closeHeaders('Corrección de una baja');
			lineIds = ctx.invoices
				.filter((invoice) => isEditablePending(invoice) && !hasErpDraft(invoice))
				.flatMap((invoice) => {
					const visible = new Set(invoice.lines.map((line) => line.visible_line_id).filter(Boolean));

					return invoice.lines.filter(
						(line) =>
							line.contract_item_id === parent.id &&
							(line.billing_period_start ?? '') >= start &&
							line.description_locked !== true &&
							line.quantity_source !== 'manual' &&
							!isConsumptionLine(line) &&
							!visible.has(line.id)
					);
				})
				.map((line) => line.id);
			if (lineIds.length) p.ops.push({ kind: 'regenerate_descriptions', line_ids: lineIds });
			if (compensations.length) p.extras.issued_compensation = compensations;
			p.mrrDelta = round2(p.toContract(monthlyDelta, parent.currency, start));
			p.extras.items_after = [
				{
					item_id: record.id,
					product_name: record.product_name,
					account_before: record.account?.trim() || null,
					account: record.account?.trim() || null,
					changes,
				},
			];
			summary = {
				related_item_id: parent.id,
				downsell_start: start,
				mrr_delta: p.mrrDelta,
				...(compensations.length ? { issued_overcharge: 'compensate_next', issued_compensation: compensations } : {}),
			};
		}
	}

	return p.finish({
		type: 'ITEM_CORRECTED',
		subtype: 'downsell_quantity',
		title: 'Baja corregida',
		description: `"${name}": cantidad dada de baja ${changes[0]?.before ?? '—'} → ${changes[0]?.after ?? '—'}${compensationSentence(compensations)}`,
		amount_delta: 0,
		items_affected: [record?.id, parent?.id].filter((id): id is string => Boolean(id)),
		metadata: {
			items: record ? [{ item_id: record.id, product_name: record.product_name, changes }] : [],
			pending_descriptions_updated: lineIds.length,
			...summary,
		},
	});
}

/** Un dato corregido del ítem (antes → después) en el preview y en `metadata.items[].changes` del evento `ITEM_CORRECTED`. */
export interface ItemCorrectionChange {
	field: ItemCorrectionField;
	before: string | number | null;
	after: string | number | null;
}

type ItemUpdateSet = Extract<WriteOp, { kind: 'update_item' }>['set'];

/**
 * `item_update` con `price` = **corregir el modelo de precio mal cargado** (caso CTR-2026-425Bolivia, 13-11: ítem creado con cantidad fija
 * que era por consumo). `price_model_change` corta en el próximo período y deja el primero con el modelo anterior; esto es una
 * corrección: el ítem se reescribe en su lugar **desde su inicio** (sin RENEWAL ni Expansión/Contracción, misma `categoria` y
 * `booking_date`), nace su fila de `prices` (owner contract; versión siguiente si ya tenía una) y todas sus Por Emitir se rehacen con el
 * modelo nuevo (`{ item_id, price, billing_method?, quantity?, discount_value? }`, un ítem por cambio y sin otros datos en el mismo paso).
 * Pasar a consumo exige cobro Vencido, salvo asiento. MRR = el modelo nuevo a la cantidad base; devengo reconstruido desde el inicio.
 * Bloqueos: ya tiene facturas emitidas (`issued_invoices_for_item`: lo emitido no se corrige así; va "Cambiar el modelo de precio" desde
 * el período siguiente), ajustes vigentes colgados (`item_with_adjustments`), Por Emitir facturada por OC (`partial_billing_invoice`),
 * consumo registrado con modelo nuevo de cantidad fija, período cerrado, ítem con baja o ya renovado. Las líneas editadas a mano se
 * reemplazan (aviso `manual_edit_replaced`). Evento `ITEM_CORRECTED` subtipo `price_model`.
 */
function planPriceModelCorrection(ctx: ChangeContext, req: ContractChangeRequestDto): ChangePlan {
	const p = new Planner(ctx, req, 'item_update');
	const refs = (req.change.items ?? []) as Array<Record<string, unknown>>;
	const field = 'change.items.0';
	const ref = refs[0] ?? {};
	let mrrDelta = 0;
	let summary: Record<string, unknown> = {};
	let engineItem: NewItemRow | null = null;

	p.assertState();
	if (refs.length !== 1) p.error('change.items', 'Corrige el modelo de precio de un ítem a la vez');
	if (ITEM_CORRECTION_FIELDS.some((name) => name in ref && name !== 'quantity' && name !== 'discount_value'))
		p.error(field, 'Corrige el modelo de precio en un paso aparte de los demás datos del ítem');
	const item = p.findItem(String(ref.item_id ?? ''), `${field}.item_id`);
	const priceDto = ref.price && typeof ref.price === 'object' ? (ref.price as PriceSpec) : null;
	const spec = priceDto ? normalizePriceSpec(priceDto) : null;
	const requestedMethod = ref.billing_method === undefined || ref.billing_method === null ? null : String(ref.billing_method);
	const methodValid = requestedMethod === null || (BILLING_METHODS as readonly string[]).includes(requestedMethod);
	const billingMethod = methodValid ? (requestedMethod ?? item?.billing_method ?? 'Anticipado') : (item?.billing_method ?? 'Anticipado');
	const current = item ? priceSpecFromRow(item.raw) : null;
	// "Actualizar el precio" desde el primer período del producto (`price_update`, F23): mismos pasos que la corrección, con el mismo
	// modelo; también sobre un producto ya renovado, conserva las cantidades a mano y, si es un RENEWAL, su alza o baja queda en el devengo.
	const priceUpdate = ref.price_update === true;
	let valid = Boolean(spec) && methodValid;
	let keptManual: Map<string, number> = new Map();

	if (!spec) p.error(`${field}.price`, priceUpdate ? 'Indica los valores nuevos del precio' : 'Indica el modelo de precio correcto');
	if (!methodValid) p.error(`${field}.billing_method`, 'Modo de cobro inválido: Anticipado o Vencido');
	if (priceUpdate && item) {
		const mismatch = priceUpdateMismatch(item, current, spec);

		if (mismatch) {
			p.error(`${field}.price.model`, mismatch, PRICE_MODEL_CHANGE_CODES.update_changes_model);
			valid = false;
		}
		if (requestedMethod !== null && methodValid && requestedMethod !== (item.billing_method ?? 'Anticipado')) {
			p.error(`${field}.billing_method`, 'Actualizar el precio no cambia el modo de cobro: usa "Cambió cuándo se factura"');
			valid = false;
		}
	}
	for (const error of spec ? validatePriceSpec(spec) : []) {
		p.error(`${field}.price.${error.field}`, error.message);
		valid = false;
	}
	if (item && spec && valid) {
		if (isMetered(spec)) {
			const metricId = spec.billable_metric_id ?? null;
			const status = metricId ? ctx.billable_metrics?.get(metricId) : undefined;

			if (!metricId) p.error(`${field}.price.billable_metric_id`, 'Elige la métrica que se mide');
			else if (!status) p.error(`${field}.price.billable_metric_id`, 'La métrica facturable no existe en el holding');
			else if (status !== 'active') p.error(`${field}.price.billable_metric_id`, 'La métrica facturable está archivada');
			if (billingMethod === 'Anticipado' && spec.model !== 'seat') p.error(`${field}.billing_method`, METERED_ADVANCE_MESSAGE);
		}
		if (item.is_recurring === false || !item.start_date || !item.end_date)
			p.error(`${field}.item_id`, `"${item.product_name}" no es recurrente o no tiene inicio y fin: no lleva modelo de precio`);
		if (item.related_item_id && DELTA_CATEGORIES.has(item.categoria ?? ''))
			p.error(`${field}.item_id`, `"${item.product_name}" es un ajuste de otro ítem: corrige el modelo en el ítem base`);
		if (
			current &&
			JSON.stringify(normalizePriceSpec(current)) === JSON.stringify(spec) &&
			billingMethod === (item.billing_method ?? 'Anticipado') &&
			(ref.quantity === undefined || ref.quantity === null || num(ref.quantity) === num(item.quantity))
		)
			p.error(
				`${field}.price`,
				priceUpdate
					? `"${item.product_name}" ya tiene esos valores: cambia al menos uno`
					: `"${item.product_name}" ya tiene ese modelo de precio`,
				PRICE_MODEL_CHANGE_CODES.same_model
			);
	}
	if (
		item &&
		spec &&
		valid &&
		item.is_recurring !== false &&
		item.start_date &&
		item.end_date &&
		!p.errors.length &&
		p.assertRemovable(item, priceUpdate)
	) {
		const start = item.start_date;
		const successor = item.renewed_by_item_id ? (ctx.items.find((row) => row.id === item.renewed_by_item_id) ?? null) : null;

		if (item.renewed_by_item_id && (!successor || successor.start_date !== addDays(item.end_date, 1)))
			p.block(
				'item_already_renewed',
				`"${item.product_name}" ya fue renovado y su renovación no parte al día siguiente de su fin: el precio se actualiza en el producto de la renovación`
			);
		const ids = new Set([item.id]);
		const ownLines = (invoice: ChangeInvoiceRow) => invoice.lines.filter((line) => line.contract_item_id === item.id);
		const issued = ctx.invoices.filter((invoice) => isIssued(invoice) && ownLines(invoice).length > 0);
		const adjustments = ctx.items.filter(
			(row) => row.related_item_id === item.id && DELTA_CATEGORIES.has(row.categoria ?? '') && !row.churn_date
		);
		const pending = ctx.invoices.filter((invoice) => isEditablePending(invoice) && ownLines(invoice).length > 0);

		p.assertOpenPeriod(start, `El inicio de "${item.product_name}"`);
		p.assertNoUnified(ids, start);
		if (issued.length)
			p.block(
				'issued_invoices_for_item',
				`"${item.product_name}" ya tiene ${issued.length === 1 ? 'una factura emitida' : `${issued.length} facturas emitidas`} (${issued
					.slice(0, 3)
					.map(invoiceName)
					.join(', ')}${issued.length > 3 ? '…' : ''}): ${
					priceUpdate ? 'el precio solo se actualiza desde el inicio' : 'el modelo solo se corrige desde el inicio'
				} cuando nada se ha emitido`,
				priceUpdate
					? 'Elige el período siguiente a lo emitido; lo emitido se corrige con nota de crédito'
					: 'Usa "Cambiar el modelo de precio" desde el período siguiente a lo emitido; lo emitido se corrige con nota de crédito'
			);
		if (adjustments.length)
			p.block(
				'item_with_adjustments',
				`"${item.product_name}" tiene ${adjustments.length === 1 ? 'un ajuste vigente' : `${adjustments.length} ajustes vigentes`} (ampliación o reducción): no se reescribe desde el inicio`,
				priceUpdate
					? 'Elige un período posterior al primero: el precio nuevo absorbe los ajustes desde su fecha'
					: 'Usa "Cambiar el modelo de precio": el modelo nuevo absorbe los ajustes desde su fecha'
			);
		if (pending.some(isPartialBilled))
			p.block(
				'partial_billing_invoice',
				`"${item.product_name}" tiene una factura por emitir facturada por OC: no se rehace sola`,
				PARTIAL_BILLING_STEP
			);
		const recorded = recordedConsumption(ctx, item.id, start);

		if (recorded.length && !isMetered(spec))
			p.block(
				PRICE_MODEL_CHANGE_CODES.corrections_on_fixed,
				`"${item.product_name}" tiene consumos registrados (${recorded.map((entry) => entry.period_start).join(', ')}) y el modelo correcto es de cantidad fija`,
				'Elige cantidad por consumo o quita primero los consumos registrados'
			);
		const hasManual = pending.some((invoice) => ownLines(invoice).some((line) => line.quantity_source === 'manual'));

		keptManual = priceUpdate && isMetered(spec) ? manualQuantities(ctx, item.id, start) : new Map();
		if (priceUpdate) warnKeptOnUpdate(p, item.product_name ?? 'Producto', keptManual, recorded);
		if (hasManual && !keptManual.size)
			p.warn(
				'manual_edit_replaced',
				priceUpdate
					? `Hay líneas de "${item.product_name}" editadas a mano: vuelven a la cantidad acordada con el precio nuevo`
					: `Hay líneas de "${item.product_name}" editadas a mano: se reemplazan por las del modelo correcto`
			);
		const quantity = ref.quantity !== undefined && ref.quantity !== null ? num(ref.quantity) : num(item.quantity);
		const pct =
			ref.discount_value !== undefined && ref.discount_value !== null
				? num(ref.discount_value)
				: item.discount_type === 'Porcentaje'
					? num(item.discount_value)
					: 0;

		if (quantity <= 0) p.error(`${field}.quantity`, 'La cantidad base debe ser mayor que 0');
		if (item.discount_type === 'Monto fijo' && num(item.discount_value) > 0)
			p.warn(
				'fixed_discount_dropped',
				`El descuento en monto fijo de "${item.product_name}" no aplica a un modelo de precio: se tarifa sin él`
			);
		const frequency = (item.billing_frequency ?? 'Mensual') as BillingFrequency;
		const term = num(item.term_months) || monthsCeil(start, item.end_date);
		const oldMonthly = round2(itemMonthly(item));
		const monthlyNew = round2(
			pricedMonthlyEquivalent(spec, { quantity, billing_frequency: frequency, is_recurring: true, term_months: term }, pct)
		);
		const unit = quantity > 0 && pct < 100 ? round6(monthlyNew / (quantity * (1 - pct / 100))) : 0;
		const finalPrice = round2(monthlyNew * term);
		const derived = pricingFields(
			{
				unit_price: unit,
				annual_unit_price: round6(unit * 12),
				price_entry_mode: 'monthly',
				quantity,
				billing_frequency: frequency,
				is_recurring: true,
				final_price: finalPrice,
				term_months: term,
				discount_type: pct > 0 ? 'Porcentaje' : null,
				discount_value: pct,
				categoria: item.categoria,
			},
			'contract_items'
		);
		const set: ItemUpdateSet = {
			quantity,
			unit_price: derived.unit_price,
			annual_unit_price: derived.annual_unit_price,
			annual_price: derived.annual_price,
			price_entry_mode: derived.price_entry_mode,
			discount_type: pct > 0 ? 'Porcentaje' : null,
			discount_value: pct,
			monthly_price: derived.monthly_price,
			billing_period_price: derived.billing_period_price,
			price: round2(unit * quantity * term),
			final_price: finalPrice,
			billing_method: billingMethod,
		};

		if (!p.blockers.length && !p.errors.length) {
			// Las líneas del ítem salen de todas sus Por Emitir (también las editadas a mano) y el generador las rehace con el modelo correcto,
			// cada una en la factura que ya cobraba su período, aunque se haya reprogramado a otro mes (F22, Ransa Ecuador 21-12). Si además
			// cambia el modo de cobro, las fechas siguen al modo nuevo: rige la regla del mes.
			const sameMethod = billingMethod === (item.billing_method ?? 'Anticipado');

			p.forceManual = true;
			p.mergeIntoPast = true;
			for (const invoice of pending)
				for (const line of ownLines(invoice)) {
					if (sameMethod) p.keepPeriodInvoice(item.id, invoice, line);
					p.deleteLine(invoice, line);
				}
			p.ops.push({ kind: 'update_item', item_id: item.id, set });
			p.ops.push({
				kind: 'set_item_price',
				item_id: item.id,
				product_id: item.product_id,
				currency: item.currency ?? ctx.contract.contract_currency,
				name: typeof item.raw.price_name === 'string' && item.raw.price_name ? item.raw.price_name : (item.product_name ?? 'Producto'),
				spec,
				version: item.price_id ? num(item.raw.price_version ?? 1) + 1 : 1,
				supersedes_price_id: item.price_id ?? null,
			});
			const after = p.itemsAfter.find((row) => row.id === item.id)!;

			Object.assign(after, set);
			p.adjusted.push(previewOf(after));
			if (priceUpdate && Math.abs(monthlyNew - oldMonthly) >= 0.01) {
				// Un RENEWAL que parte con el precio nuevo: su alza o baja contra lo que renovó queda en el devengo del mes en que parte
				// (`apply_renewal_price_split`). Si ya traía unitario base (se renovó con otro precio), ese base sigue valiendo.
				const ownBase = item.raw.renewal_base_unit_price;
				const renewed = item.renews_item_id ? ctx.items.find((row) => row.id === item.renews_item_id) : null;
				const baseQuantity = num(renewed?.quantity ?? item.quantity) > 0 ? num(renewed?.quantity ?? item.quantity) : 1;

				if (item.categoria === 'RENEWAL' && (ownBase === null || ownBase === undefined))
					p.ops.push({ kind: 'set_renewal_base', item_id: item.id, renewal_base_unit_price: round6(oldMonthly / baseQuantity) });
				// Su renovación ya creada mide su delta contra el valor nuevo: sin esto contaría el alza otra vez al partir.
				if (successor) {
					const successorMonthly = round2(itemMonthly(successor));

					p.ops.push({
						kind: 'set_renewal_base',
						item_id: successor.id,
						renewal_base_unit_price:
							Math.abs(successorMonthly - monthlyNew) >= 0.01 && quantity > 0 ? round6(monthlyNew / quantity) : null,
					});
					p.warn(
						'renewal_kept',
						`"${item.product_name}" ya tiene su renovación desde el ${successor.start_date}: el precio nuevo rige hasta el ${item.end_date} y la renovación sigue con sus valores`
					);
				}
			}
			// Mismo ítem (su id como clave): el generador tarifa con el modelo nuevo y el consumo ya registrado de cada período.
			engineItem = {
				key: item.id,
				product_id: item.product_id,
				product_name: item.product_name ?? 'Producto',
				account: item.account,
				item_type: item.item_type,
				unit_of_measure: item.unit_of_measure,
				categoria: item.categoria ?? 'NEW',
				quantity,
				unit_price: unit,
				annual_unit_price: round6(unit * 12),
				price_entry_mode: 'monthly',
				discount_type: pct > 0 ? 'Porcentaje' : null,
				discount_value: pct,
				price: round2(unit * quantity * term),
				final_price: finalPrice,
				currency: item.currency ?? ctx.contract.contract_currency,
				billing_frequency: frequency,
				billing_method: billingMethod,
				is_recurring: true,
				start_date: start,
				end_date: item.end_date,
				term_months: term,
				related_item_id: item.related_item_id ?? null,
				renews_item_id: item.renews_item_id ?? null,
				booking_date: item.booking_date ?? ctx.today,
				auto_renew: item.auto_renew,
				price_id: null,
				quote_item_id: null,
				billing_anchor_day: validAnchorDay(item.billing_anchor_day),
				price_spec: spec,
				consumption: withManualQuantities(recorded, keptManual),
			};
			p.touchRsm(start);
			mrrDelta = p.toContract(round2(monthlyNew - oldMonthly), item.currency, start);
		}
		summary = {
			item_id: item.id,
			from: start,
			correction: !priceUpdate,
			...(priceUpdate ? { price_update: true, manual_periods: [...keptManual.keys()].sort(), renewal_item_id: successor?.id ?? null } : {}),
			model_before: current?.model ?? 'standard',
			quantity_type_before: current?.quantity_type ?? 'fixed',
			model_after: spec.model,
			quantity_type_after: spec.quantity_type,
			base_quantity: quantity,
			billing_method_before: item.billing_method ?? 'Anticipado',
			billing_method_after: billingMethod,
			monthly_before: oldMonthly,
			monthly_after: monthlyNew,
			supersedes_price_id: item.price_id ?? null,
			consumption_periods: recorded.map((entry) => entry.period_start),
		};
	}
	if (engineItem) p.addGeneratedInvoices([engineItem], 'cycle');
	if (engineItem && item) keepManualSource(p, item.id, keptManual);
	p.closeHeaders(priceUpdate ? 'Actualización de precio' : 'Corrección del modelo de precio');
	p.mrrDelta = round2(mrrDelta);
	const describe = priceModelName;

	if (priceUpdate) {
		// Un RENEWAL que parte con otro precio registra su Expansión o Contracción; un producto nuevo entra con el valor actualizado.
		const moves = item?.categoria === 'RENEWAL' && Math.abs(mrrDelta) >= 0.005;

		return p.finish({
			type: moves ? (mrrDelta > 0 ? 'UPSELL' : 'DOWNSELL') : 'ITEM_CORRECTED',
			subtype: 'price_update',
			title: 'Actualización de precio',
			description: item
				? `Se actualizó el precio de "${item.product_name}" (${describe(summary.model_after, summary.quantity_type_after)}) desde su inicio${
						mrrDelta ? ` · MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)}` : ''
					}`
				: 'Actualización de precio',
			amount_delta: round2(mrrDelta),
			items_affected: item ? [item.id] : [],
			metadata: { price_model: summary },
		});
	}

	return p.finish({
		type: 'ITEM_CORRECTED',
		subtype: 'price_model',
		title: 'Corrección del modelo de precio',
		description: item
			? `Se corrigió el modelo de precio de "${item.product_name}" desde su inicio: ${describe(summary.model_before, summary.quantity_type_before)} → ${describe(
					summary.model_after,
					summary.quantity_type_after
				)}${mrrDelta ? ` · MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)}` : ''}`
			: 'Corrección del modelo de precio',
		amount_delta: round2(mrrDelta),
		items_affected: item ? [item.id] : [],
		metadata: { price_model: summary },
	});
}

/** Texto de un valor corregido para la descripción del evento ("sin cuenta" / "sin tipo" para null; modo del precio en palabras). */
export const correctionValueText = (field: ItemCorrectionField, value: string | number | null) => {
	if (value === null)
		return field === 'account' ? 'sin cuenta' : field === 'item_type' ? 'sin tipo' : field === 'discount_value' ? '0 %' : 'sin valor';
	if (field === 'price_entry_mode') return value === 'annual' ? 'anual' : 'mensual';
	const text = typeof value === 'number' ? value.toLocaleString('es-CL', { maximumFractionDigits: 6 }) : value;

	return field === 'discount_value' ? `${text} %` : text;
};

/** Valida y normaliza un ítem del pedido: qué cambia (antes → después), la fila a escribir y, si cambia el valor, los valores comerciales. */
function parseCorrection(
	p: Planner,
	item: ChangeItemRow,
	ref: Record<string, unknown>,
	field: string
): { changes: ItemCorrectionChange[]; set: ItemUpdateSet; values: CorrectionValues | null; start: string | null; end: string | null } | null {
	const changes: ItemCorrectionChange[] = [];
	const set: ItemUpdateSet = {};
	let valid = true;
	const text = (name: 'account' | 'product_name' | 'item_type', max: number, required: boolean) => {
		if (!(name in ref)) return;
		const value = ref[name];

		if (value !== null && value !== undefined && typeof value !== 'string') {
			p.error(`${field}.${name}`, `${CORRECTION_FIELD_LABELS[name][0].toUpperCase()}${CORRECTION_FIELD_LABELS[name].slice(1)} inválida`);
			valid = false;

			return;
		}
		const after = typeof value === 'string' && value.trim() ? value.trim() : null;

		if (required && !after) {
			p.error(`${field}.${name}`, 'La glosa del ítem no puede quedar vacía');
			valid = false;

			return;
		}
		if (after && after.length > max) {
			p.error(`${field}.${name}`, `Máximo ${max} caracteres`);
			valid = false;

			return;
		}
		const before = (item[name] as string | null)?.trim() || null;

		if (after === before) {
			if (name === 'account' && Object.keys(ref).filter((key) => key !== 'item_id').length === 1) {
				p.error(`${field}.account`, `"${item.product_name}" ya tiene esa cuenta`);
				valid = false;
			}

			return;
		}
		changes.push({ field: name, before, after });
		set[name] = after as never;
	};

	text('account', 128, false);
	text('product_name', 500, true);
	text('item_type', 64, false);
	// Fecha de inicio (caso CTR-2026-191, 07-10): solo se valida la forma aquí; las reglas del movimiento las aplica `startCorrectionSet`.
	let start: string | null = null;

	if ('start_date' in ref && ref.start_date !== null && ref.start_date !== undefined) {
		if (!isIsoDay(ref.start_date)) {
			p.error(`${field}.start_date`, 'Fecha de inicio inválida (YYYY-MM-DD)');
			valid = false;
		} else if (ref.start_date !== item.start_date) {
			start = ref.start_date;
			changes.push({ field: 'start_date', before: item.start_date, after: start });
		}
	}
	// Fecha de fin (caso S02762, 07-10): solo la forma aquí; las reglas del movimiento las aplica `endCorrectionSet`.
	let end: string | null = null;

	if ('end_date' in ref && ref.end_date !== null && ref.end_date !== undefined) {
		if (!isIsoDay(ref.end_date)) {
			p.error(`${field}.end_date`, 'Fecha de fin inválida (YYYY-MM-DD)');
			valid = false;
		} else if (ref.end_date !== item.end_date) {
			end = ref.end_date;
			changes.push({ field: 'end_date', before: item.end_date, after: end });
		}
	}
	const number = (name: 'quantity' | 'unit_price' | 'discount_value', check: (value: number) => string | null): number | null => {
		if (!(name in ref) || ref[name] === null || ref[name] === undefined) return null;
		const value = Number(ref[name]);
		const message = typeof ref[name] !== 'number' || !Number.isFinite(value) ? 'Número inválido' : check(value);

		if (message) {
			p.error(`${field}.${name}`, message);
			valid = false;

			return null;
		}

		return value;
	};
	const quantity = number('quantity', (value) => (value <= 0 ? 'La cantidad debe ser mayor que 0' : null));
	const unitIn = number('unit_price', (value) => (value < 0 ? 'El precio no puede ser negativo' : null));
	const pctIn = number('discount_value', (value) => (value < 0 || value > 100 ? 'El descuento va de 0 a 100 %' : null));
	const modeIn = ref.price_entry_mode;

	if (modeIn !== undefined && modeIn !== null && modeIn !== 'monthly' && modeIn !== 'annual') {
		p.error(`${field}.price_entry_mode`, 'Precio ingresado: mensual (monthly) o anual (annual)');
		valid = false;
	}
	if (!valid) return null;
	const modeBefore = item.price_entry_mode === 'annual' ? 'annual' : 'monthly';
	const mode = (modeIn as 'monthly' | 'annual' | null | undefined) ?? modeBefore;
	const unitBefore = num(item.unit_price ?? num(item.annual_unit_price) / 12);
	const unit = unitIn === null ? unitBefore : mode === 'annual' ? round6(unitIn / 12) : unitIn;
	const pctBefore = item.discount_type === 'Porcentaje' || !item.discount_type ? num(item.discount_value) : null;
	const pct = pctIn ?? pctBefore;
	const quantityBefore = num(item.quantity);
	const shown = (value: number, entry: 'monthly' | 'annual') => (entry === 'annual' ? round6(value * 12) : round6(value));

	if (quantity !== null && quantity !== quantityBefore) changes.push({ field: 'quantity', before: quantityBefore, after: quantity });
	if (mode !== modeBefore) changes.push({ field: 'price_entry_mode', before: modeBefore, after: mode });
	if (Math.abs(unit - unitBefore) > 1e-6) changes.push({ field: 'unit_price', before: shown(unitBefore, modeBefore), after: shown(unit, mode) });
	if (pctIn !== null && pctIn !== pctBefore) changes.push({ field: 'discount_value', before: pctBefore, after: pctIn });
	const valueChanged = changes.some((change) => COMMERCIAL_CORRECTION_FIELDS.has(change.field));

	if (!valueChanged) return { changes, set, values: null, start, end };
	if (REMOVAL_CATEGORIES.has(item.categoria ?? '')) {
		p.error(field, `"${item.product_name}" es el registro de una baja: su valor no se corrige`);

		return null;
	}
	const spec = priceSpecFromRow(item.raw);

	if (spec && !isStandardFixed(spec)) {
		p.error(field, `"${item.product_name}" tiene modelo de precio (${spec.model}): su valor se corrige editando el precio del ítem`);

		return null;
	}
	const quantityAfter = quantity ?? quantityBefore;
	// Descuento: el % pedido (0 = sin descuento); sin pedido, el del ítem (un "Monto fijo" se conserva tal cual).
	const discountType = pctIn === null ? item.discount_type : pctIn > 0 ? 'Porcentaje' : null;
	const discountValue = pctIn === null ? num(item.discount_value) : pctIn;
	const pricing = itemPricing({
		quantity: quantityAfter,
		unit_price: unit,
		term_months: item.term_months,
		billing_frequency: item.billing_frequency ?? 'Mensual',
		discount_value: discountValue,
		discount_type: discountType,
	});
	const fields = pricingFields(
		{
			unit_price: mode === 'annual' ? null : unit,
			annual_unit_price: mode === 'annual' ? round6(unit * 12) : null,
			price_entry_mode: mode,
			quantity: quantityAfter,
			billing_frequency: item.billing_frequency,
			is_recurring: item.is_recurring !== false,
			final_price: pricing.final_price,
			term_months: item.term_months,
			discount_type: discountType,
			discount_value: discountValue,
			categoria: item.categoria,
		},
		'contract_items'
	);

	Object.assign(set, {
		quantity: quantityAfter,
		unit_price: fields.unit_price,
		annual_unit_price: fields.annual_unit_price,
		annual_price: fields.annual_price,
		price_entry_mode: fields.price_entry_mode,
		discount_type: discountType,
		discount_value: discountValue,
		price: pricing.price,
		final_price: pricing.final_price,
		monthly_price: fields.monthly_price,
		billing_period_price: fields.billing_period_price,
	});

	return {
		changes,
		set,
		values: {
			quantity: quantityAfter,
			unit,
			pct: pct ?? 0,
			quantity_changed: quantityAfter !== quantityBefore,
			unit_changed: Math.abs(unit - unitBefore) > 1e-6,
			pct_given: pctIn !== null,
		},
		start,
		end,
	};
}

/** ¿Fecha ISO `YYYY-MM-DD` real? */
const isIsoDay = (value: unknown): value is string =>
	typeof value === 'string' &&
	/^\d{4}-\d{2}-\d{2}$/.test(value) &&
	!Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
	new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/**
 * `item_update` con fecha de inicio (caso CTR-2026-191, decisión de Domi 07-10): reglas del movimiento y campos derivados del ítem.
 * Solo ítems recurrentes que no son baja ni renovación; el nuevo inicio ≤ fin del ítem y antes de su baja; un ítem de ciclo propio
 * (§9.3.9) parte su día; el día de ciclo del contrato (si sale del inicio de los ítems) no puede cambiar; sus ajustes no pueden partir
 * antes. El mes del inicio más temprano debe estar abierto. `term_months` = meses cubiertos; `price`/`final_price` escalan con los meses
 * de ciclo (`monthsBetween`, como al crear), así se respeta cómo se calculó el valor del ítem (modelo de precio, monto fijo).
 */
function startCorrectionSet(
	p: Planner,
	item: ChangeItemRow,
	to: string,
	field: string,
	contractAnchor: number,
	explicitEnd: string | null = null
): ItemUpdateSet | null {
	const from = item.start_date;
	const name = item.product_name ?? 'El ítem';
	const fail = (message: string) => {
		p.error(`${field}.start_date`, message);

		return null;
	};

	if (!from) return fail(`"${name}" no tiene fecha de inicio que corregir`);
	if (item.is_recurring === false)
		return fail(`"${name}" es un cargo único: su fecha no se corrige aquí (quítalo y agrégalo con la fecha correcta)`);
	if (REMOVAL_CATEGORIES.has(item.categoria ?? '')) return fail(`"${name}" es el registro de una baja: su inicio no se corrige`);
	if (item.renews_item_id) return fail(`"${name}" es la renovación de otro ítem: su inicio sigue al fin del anterior`);
	// Con el fin corregido en el mismo cambio (Domi 22-10, CTR-2026-164), el inicio se compara con ese fin; su plazo y valor los calcula `endCorrectionSet`.
	if (explicitEnd && to > explicitEnd) return fail(`El inicio no puede quedar después del fin corregido (${explicitEnd})`);
	if (!explicitEnd && item.end_date && to > item.end_date) return fail(`El inicio no puede quedar después del fin del ítem (${item.end_date})`);
	if (item.churn_date && to >= item.churn_date) return fail(`El inicio debe ser anterior a la baja del ítem (${item.churn_date})`);
	const own = validAnchorDay(item.billing_anchor_day);

	if (own && Number(to.slice(8, 10)) !== own) return fail(`"${name}" se factura con ciclo propio el día ${own}: el nuevo inicio debe caer ese día`);
	const adjustment = p.ctx.items.find((row) => row.related_item_id === item.id && row.id !== item.id && row.start_date && row.start_date < to);

	if (adjustment)
		return fail(
			`"${adjustment.product_name}" ajusta este ítem desde el ${adjustment.start_date}: el inicio no puede quedar después de esa fecha`
		);
	const anchorAfter = anchorDayOf(
		p.ctx.contract,
		p.ctx.items.map((row) => (row.id === item.id ? { ...row, start_date: to } : row))
	);

	if (anchorAfter !== contractAnchor)
		return fail(`Con ese inicio cambiaría el día de facturación del contrato (día ${contractAnchor} → día ${anchorAfter}): revisa la fecha`);
	p.assertOpenPeriod(to < from ? to : from, 'El inicio del ítem');
	const set: ItemUpdateSet = { start_date: to };

	if (item.end_date && !explicitEnd) {
		const anchor = anchorOfItem(item, contractAnchor);
		const monthsBefore = monthsBetween(from, item.end_date, anchor);
		const monthsAfter = monthsBetween(to, item.end_date, anchor);

		set.term_months = monthsCeil(to, item.end_date);
		if (monthsBefore > 0) {
			set.price = round2((num(item.price) * monthsAfter) / monthsBefore);
			set.final_price = round2((num(item.final_price) * monthsAfter) / monthsBefore);
		}
	}

	return set;
}

/**
 * Facturas de un ítem con el inicio corregido (`from` → `row.start_date`):
 * - Bloqueo si una factura vigente que el cambio no puede tocar cobra el ítem antes del nuevo inicio: emitida sin anular
 *   (`issued_invoice_before_start`: anularla con NC sin reemitir) o Por Emitir unificada/heredada (`pending_invoice_before_start`).
 * - Por Emitir: se quitan las líneas del ítem con período antes del nuevo inicio (la factura sin líneas se cancela en `closeHeaders`) y,
 *   al adelantar, el tramo inicial prorrateado del inicio anterior.
 * - El generador rehace solo los días sin factura vigente entre el nuevo inicio y el fin del primer período (o el día antes del inicio
 *   anterior al adelantar, o el fin de lo quitado): mismo prorrateo que al crear el ítem; se funde con la Por Emitir del mes o va aparte.
 */
/**
 * Unificada Por Emitir cuyo origen de este contrato está en el contexto como editable o con borrador en el ERP (Brightcell 10-11): la
 * corrección se aplica al origen y la unificada se re-copia sola (`unifiedToResync`), o la bloquea `assertNoUnified` con el paso
 * correcto (restablecer el borrador). No se bloquea como "Por Emitir que no se puede ajustar" (caso Brightcell: mover el inicio del upsell
 * de octubre a noviembre con la factura de octubre unificada).
 */
const unifiedHandledByOrigins = (ctx: ChangeContext, invoice: ChangeInvoiceRow) =>
	isUnified(invoice) &&
	invoice.status === PENDING_STATUS &&
	invoice.is_active &&
	ctx.invoices.some(
		(origin) => origin.consolidated_into_invoice_id === invoice.id && (origin.unified_state === 'editable' || origin.unified_state === 'in_erp')
	);

function moveItemStartInvoices(p: Planner, item: ChangeItemRow, row: ChangeItemRow, contractAnchor: number) {
	const from = item.start_date!;
	const to = row.start_date!;
	const name = item.product_name ?? 'el ítem';
	const lineStart = (line: ChangeInvoiceLineRow) => line.billing_period_start ?? line.billing_period_end ?? '';
	const itemLines = (invoice: ChangeInvoiceRow) => invoice.lines.filter((line) => line.contract_item_id === item.id);

	for (const invoice of p.ctx.invoices) {
		if (invoice.status === 'Cancelada' || !invoice.is_active || /^(NC|ND)$/i.test(invoice.document_type ?? '') || isEditablePending(invoice))
			continue;
		if (!itemLines(invoice).some((line) => lineStart(line) && lineStart(line) < to)) continue;
		if (unifiedHandledByOrigins(p.ctx, invoice)) continue;
		if (isIssued(invoice))
			p.block(
				'issued_invoice_before_start',
				`Anula con nota de crédito la factura ${invoiceName(invoice)} antes de mover el inicio: cobra "${name}" antes del ${to}`,
				'Anúlala desde su vista rápida con una nota de crédito, sin reemitir, y vuelve a corregir la fecha'
			);
		else if (invoice.status === PENDING_STATUS)
			p.block(
				'pending_invoice_before_start',
				`La factura ${invoiceName(invoice)} cobra "${name}" antes del ${to} y el cambio no puede ajustarla`,
				'Desunifícala o cancélala desde Facturación y vuelve a corregir la fecha'
			);
	}
	// Unificadas con líneas del ítem desde el inicio más temprano: aviso `unified_resync` (editable) o bloqueo (borrador en el ERP / emitida).
	p.assertNoUnified(new Set([item.id]), from < to ? from : to);
	const anchor = anchorOfItem(item, contractAnchor);
	// Al adelantar, el tramo inicial prorrateado del inicio anterior se rehace junto con los días nuevos (un solo período, como al crear).
	const oldStub = to < from && Number(from.slice(8, 10)) !== anchor;
	const firstPeriod = itemPeriods(engineShape(row), contractAnchor)[0];
	let through = firstPeriod?.period_end ?? to;

	if (to < from && addDays(from, -1) > through) through = addDays(from, -1);
	for (const invoice of p.ctx.invoices.filter(isEditablePending)) {
		const lines = itemLines(invoice).filter((line) => lineStart(line) < to || (oldStub && lineStart(line) === from && !isConsumptionLine(line)));

		if (!lines.length || p.skipPartial(invoice)) continue;
		for (const line of lines) {
			const manual = line.quantity_source === 'manual';

			p.deleteLine(invoice, line);
			if (!manual && line.billing_period_end && line.billing_period_end > through) through = line.billing_period_end;
		}
	}
	// Las NC no descubren días (el tramo a rehacer ya pasó por los bloqueos); las anuladas y canceladas no cubren.
	const creditNotes = new Set(p.ctx.invoices.filter((invoice) => /^NC$/i.test(invoice.document_type ?? '')).map((invoice) => invoice.id));
	const restored = p.restoreItemBilling(row, to, creditNotes, {
		through,
		note: 'inicio corregido',
		...(row.end_date ? {} : { until: through }),
	});

	p.addRestoredInvoices(restored, 'se suma el tramo del nuevo inicio');
}

/** Meses, precio y valor de un ítem con el fin corregido: `term_months` cubre los meses nuevos y `price`/`final_price` escalan con los meses de ciclo. */
function endValueFields(item: ChangeItemRow, to: string, contractAnchor: number): ItemUpdateSet {
	const set: ItemUpdateSet = { end_date: to };

	if (!item.start_date || !item.end_date) return set;
	const anchor = anchorOfItem(item, contractAnchor);
	const monthsBefore = monthsBetween(item.start_date, item.end_date, anchor);
	const monthsAfter = monthsBetween(item.start_date, to, anchor);

	set.term_months = monthsCeil(item.start_date, to);
	if (monthsBefore > 0) {
		set.price = round2((num(item.price) * monthsAfter) / monthsBefore);
		set.final_price = round2((num(item.final_price) * monthsAfter) / monthsBefore);
	}

	return set;
}

/**
 * `item_update` con fecha de fin (caso S02762 de SimpliRoute, decisión de Domi 07-10: el prorrateo solo va en el primer mes; el fin de un
 * ítem debe calzar con el ciclo). Reglas: ítem recurrente con fin (no indefinido), que no es baja, sin baja registrada ni renovación; el
 * nuevo fin ≥ inicio; un ajuste no termina después que su ítem original; sus ajustes no pueden partir después del nuevo fin; el día de
 * ciclo del contrato no cambia. El mes del fin más temprano (el día siguiente) debe estar abierto. `term_months`/`price`/`final_price`
 * siguen a los meses nuevos como en `startCorrectionSet`.
 */
function endCorrectionSet(p: Planner, item: ChangeItemRow, to: string, field: string, contractAnchor: number): ItemUpdateSet | null {
	const from = item.end_date;
	const name = item.product_name ?? 'El ítem';
	const fail = (message: string) => {
		p.error(`${field}.end_date`, message);

		return null;
	};

	if (item.is_recurring === false) return fail(`"${name}" es un cargo único: no tiene fecha de fin que corregir`);
	if (REMOVAL_CATEGORIES.has(item.categoria ?? '')) return fail(`"${name}" es el registro de una baja: su fin no se corrige`);
	if (!item.start_date) return fail(`"${name}" no tiene fecha de inicio`);
	if (!from) return fail(`"${name}" no tiene fecha de fin (es sin término): para terminarlo usa "Quitar un producto"`);
	if (item.churn_date) return fail(`"${name}" tiene una baja desde el ${item.churn_date}: su fin lo marca la baja`);
	if (item.renewed_by_item_id) return fail(`"${name}" ya se renovó: su fin es el día antes de que parta la renovación`);
	if (to < item.start_date) return fail(`El fin no puede quedar antes del inicio del ítem (${item.start_date})`);
	const parent = item.related_item_id ? p.ctx.items.find((row) => row.id === item.related_item_id) : undefined;

	if (parent?.end_date && to > parent.end_date)
		return fail(`"${name}" ajusta "${parent.product_name}", que termina el ${parent.end_date}: el ajuste no puede terminar después`);
	const adjustment = p.ctx.items.find((row) => row.related_item_id === item.id && row.id !== item.id && row.start_date && row.start_date > to);

	if (adjustment)
		return fail(`"${adjustment.product_name}" ajusta este ítem desde el ${adjustment.start_date}: el fin no puede quedar antes de esa fecha`);
	const anchorAfter = anchorDayOf(
		p.ctx.contract,
		p.ctx.items.map((row) => (row.id === item.id ? { ...row, end_date: to } : row))
	);

	if (anchorAfter !== contractAnchor)
		return fail(`Con ese fin cambiaría el día de facturación del contrato (día ${contractAnchor} → día ${anchorAfter}): revisa la fecha`);
	p.assertOpenPeriod(addDays(to < from ? to : from, 1), 'El fin del ítem');

	return endValueFields(item, to, contractAnchor);
}

/**
 * Facturas de un ítem con el fin corregido (`item.end_date` → `row.end_date`), como el inicio en `moveItemStartInvoices`:
 * - Bloqueo si una factura vigente que el cambio no puede tocar cobra el ítem después del nuevo fin: emitida sin anular
 *   (`issued_invoice_after_end`: anularla con NC sin reemitir) o Por Emitir unificada/heredada (`pending_invoice_after_end`).
 * - Acortar: se quitan las líneas Por Emitir del ítem con período después del nuevo fin (la factura sin líneas se cancela en
 *   `closeHeaders`); la que contiene el nuevo fin se rehace con el generador hasta él (último tramo prorrateado como el motor).
 * - Alargar: si el fin anterior no calzaba con el ciclo, su tramo parcial Por Emitir se rehace junto con los días nuevos (un solo
 *   período); el generador agrega los períodos que faltan hasta el nuevo fin (solo los días sin factura vigente).
 */
function moveItemEndInvoices(p: Planner, item: ChangeItemRow, row: ChangeItemRow, contractAnchor: number) {
	const from = item.end_date!;
	const to = row.end_date!;
	const name = item.product_name ?? 'el ítem';
	const lineEnd = (line: ChangeInvoiceLineRow) => line.billing_period_end ?? line.billing_period_start ?? '';
	const itemLines = (invoice: ChangeInvoiceRow) => invoice.lines.filter((line) => line.contract_item_id === item.id);
	let restoreFrom: string | null = null;

	// Unificadas con líneas del ítem desde el fin más temprano: aviso `unified_resync` (editable) o bloqueo (borrador en el ERP / emitida).
	p.assertNoUnified(new Set([item.id]), to < from ? to : from);
	if (to < from) {
		for (const invoice of p.ctx.invoices) {
			if (invoice.status === 'Cancelada' || !invoice.is_active || /^(NC|ND)$/i.test(invoice.document_type ?? '') || isEditablePending(invoice))
				continue;
			if (!itemLines(invoice).some((line) => lineEnd(line) && lineEnd(line) > to)) continue;
			if (unifiedHandledByOrigins(p.ctx, invoice)) continue;
			if (isIssued(invoice))
				p.block(
					'issued_invoice_after_end',
					`Anula con nota de crédito la factura ${invoiceName(invoice)} antes de mover el fin: cobra "${name}" después del ${to}`,
					'Anúlala desde su vista rápida con una nota de crédito, sin reemitir, y vuelve a corregir la fecha'
				);
			else if (invoice.status === PENDING_STATUS)
				p.block(
					'pending_invoice_after_end',
					`La factura ${invoiceName(invoice)} cobra "${name}" después del ${to} y el cambio no puede ajustarla`,
					'Desunifícala o cancélala desde Facturación y vuelve a corregir la fecha'
				);
		}
		for (const invoice of p.ctx.invoices.filter(isEditablePending)) {
			const lines = itemLines(invoice).filter((line) => lineEnd(line) > to);

			if (!lines.length || p.skipPartial(invoice)) continue;
			for (const line of lines) {
				const start = line.billing_period_start ?? lineEnd(line);

				if (start <= to && isConsumptionLine(line)) {
					p.warn(
						'consumption_line_kept',
						`La factura ${invoiceName(invoice)} lleva el consumo registrado de "${line.description ?? line.id}" (${line.quantity}): se conserva sin prorratear`
					);
					continue;
				}
				const manual = line.quantity_source === 'manual';

				p.deleteLine(invoice, line);
				if (!manual && start <= to && (!restoreFrom || start < restoreFrom)) restoreFrom = start;
			}
		}
	} else {
		// El tramo parcial del fin anterior (fin a mitad de ciclo) se rehace con los días nuevos: un solo período, como lo arma el motor.
		const partial = lastPartialPeriod(engineShape(item), contractAnchor);

		restoreFrom = addDays(from, 1);
		if (partial)
			for (const invoice of p.ctx.invoices.filter(isEditablePending)) {
				const lines = itemLines(invoice).filter(
					(line) => line.billing_period_start === partial.period_start && !isConsumptionLine(line) && line.quantity_source !== 'manual'
				);

				if (!lines.length || p.skipPartial(invoice)) continue;
				for (const line of lines) p.deleteLine(invoice, line);
				restoreFrom = partial.period_start;
			}
	}
	if (!restoreFrom) return;
	// Las NC no descubren días (el tramo a rehacer ya pasó por los bloqueos); las anuladas y canceladas no cubren.
	const creditNotes = new Set(p.ctx.invoices.filter((invoice) => /^NC$/i.test(invoice.document_type ?? '')).map((invoice) => invoice.id));

	p.addRestoredInvoices(
		p.restoreItemBilling(row, restoreFrom, creditNotes, { through: to, note: 'fin corregido' }),
		'se suma el tramo del nuevo fin'
	);
}

/**
 * D3/MF-h: los ajustes vivos (UPSELL/DOWNSELL con `related_item_id`) que terminaban con el ítem original terminan con él en su fin corregido:
 * mismo `end_date`, sus meses y valor y sus facturas (`moveItemEndInvoices`). Devuelve los ajustes movidos.
 */
function correctAdjustmentEnds(p: Planner, item: ChangeItemRow, to: string, contractAnchor: number) {
	const moved: Array<{ item_id: string; product_name: string | null }> = [];

	for (const child of p.ctx.items) {
		if (child.related_item_id !== item.id || child.id === item.id || !DELTA_CATEGORIES.has(child.categoria ?? '')) continue;
		if (child.churn_date || child.renewed_by_item_id || !child.end_date || child.end_date !== item.end_date) continue;
		const set = endValueFields(child, to, contractAnchor);
		const row = p.itemsAfter.find((candidate) => candidate.id === child.id)!;

		p.ops.push({ kind: 'update_item', item_id: child.id, set });
		Object.assign(row, set);
		p.adjusted.push(previewOf(row));
		moveItemEndInvoices(p, child, row, contractAnchor);
		moved.push({ item_id: child.id, product_name: child.product_name });
	}

	return moved;
}

/**
 * Facturas de un ítem corregido: reescribe sus Por Emitir con los valores corregidos (respetando lo hecho a mano) y reparte entre ellas la
 * diferencia de lo ya emitido. Devuelve la diferencia (o null si no hay emitidas del ítem con diferencia).
 */
function correctItemInvoices(
	p: Planner,
	item: ChangeItemRow,
	after: CorrectionValues,
	contractAnchor: number,
	preserved: string[],
	subject: string
): IssuedDifferencePreview | null {
	const anchor = anchorOfItem(item, contractAnchor);
	const before = { unit: num(item.unit_price ?? num(item.annual_unit_price) / 12) };
	const issued: IssuedDifferencePreview['issued_invoices'] = [];

	// Emitidas (no NC/ND, no anuladas, no unificadas): no se tocan; se mide lo que debió emitirse con los valores corregidos.
	for (const invoice of p.ctx.invoices.filter((row) => isIssued(row) && row.invoice_type !== UNIFIED_INVOICE_TYPE)) {
		const lines = invoice.lines.filter((line) => line.contract_item_id === item.id);

		if (!lines.length) continue;
		const was = round2(lines.reduce((sum, line) => sum + num(line.subtotal), 0));
		const expected = round2(lines.reduce((sum, line) => sum + correctedLine(line, before, after, anchor).subtotal, 0));

		if (Math.abs(expected - was) >= 0.005)
			issued.push({
				invoice_id: invoice.id,
				invoice_number: invoice.invoice_number,
				issue_date: invoice.issue_date,
				issued: was,
				expected,
				difference: round2(expected - was),
			});
	}
	const candidates: Array<{ invoice: ChangeInvoiceRow; line: ChangeInvoiceLineRow; values: LineCorrection; target: boolean }> = [];

	for (const invoice of p.ctx.invoices.filter(isEditablePending)) {
		const lines = invoice.lines.filter((line) => line.contract_item_id === item.id);

		if (!lines.length || p.skipPartial(invoice)) continue;
		const label = `la factura ${invoiceName(invoice)}`;

		for (const line of lines) {
			if (line.quantity_source === 'manual') {
				preserved.push(`la línea editada a mano de ${label} (no se reescribe)`);
				continue;
			}
			if (line.consumption?.amount_override !== null && line.consumption?.amount_override !== undefined) {
				preserved.push(`el monto informado del consumo de ${label} (no se reescribe)`);
				continue;
			}
			if (line.consumption?.unit_price !== null && line.consumption?.unit_price !== undefined) {
				preserved.push(`el precio unitario informado en el consumo de ${label} (no se reescribe)`);
				continue;
			}
			const values = correctedLine(line, before, after, anchor);

			if (isConsumptionLine(line)) preserved.push(`la cantidad consumida registrada en ${label} (${num(line.quantity)})`);
			if (line.description_locked) preserved.push(`la glosa escrita a mano de ${label}`);
			if (p.heldOneOff(line.id)) preserved.push(`el descuento puntual de ${label}`);
			if (p.heldCompensation(line.id) > 0) preserved.push(`el ajuste por cobro en exceso de ${label}`);
			if (PER_INVOICE_FX_SOURCES.has(line.fx_rate_source ?? '')) preserved.push(`el tipo de cambio fijado en ${label}`);
			candidates.push({ invoice, line, values, target: false });
		}
	}
	const amount = round2(issued.reduce((sum, row) => sum + row.difference, 0));
	let difference: IssuedDifferencePreview | null = null;

	if (issued.length && amount !== 0) {
		// Una parte por factura por emitir (en su primera línea del ítem que admite unitario: cantidad > 0 y descuento < 100 %), en orden de emisión.
		const byInvoice = new Map<string, (typeof candidates)[number]>();

		for (const candidate of candidates)
			if (!byInvoice.has(candidate.invoice.id) && candidate.values.quantity > 0 && candidate.values.discount_pct < 100)
				byInvoice.set(candidate.invoice.id, candidate);
		const targets = [...byInvoice.values()].sort((a, b) => (a.invoice.issue_date ?? '').localeCompare(b.invoice.issue_date ?? ''));
		const currency = item.currency ?? p.ctx.contract.contract_currency;

		difference = { item_id: item.id, product_name: item.product_name, currency, amount, issued_invoices: issued, distributed_over: [] };
		if (!targets.length) {
			p.block(
				'no_pending_invoices_for_correction',
				`"${item.product_name}" ya tiene facturas emitidas con otro valor (diferencia ${currency} ${money(amount)}) y no le quedan facturas por emitir donde repartirla`,
				CORRECTION_NEXT_STEP
			);
		} else {
			const shares = telescopicShares(amount, targets.length);

			for (const [index, target] of targets.entries()) {
				const share = shares[index];
				const subtotal = round2(target.values.subtotal + share);

				if (subtotal < 0) {
					p.block(
						'correction_difference_exceeds_pending',
						`La diferencia de "${item.product_name}" (${currency} ${money(amount)}) deja en negativo la factura ${invoiceName(target.invoice)}`,
						CORRECTION_NEXT_STEP
					);
					continue;
				}
				// El ajuste entra al unitario de la línea (cantidad y descuento se conservan; neto = cantidad × unitario × (1 − descuento)).
				target.values = {
					...target.values,
					subtotal,
					unit_price: round6(subtotal / (target.values.quantity * (1 - target.values.discount_pct / 100))),
				};
				target.target = true;
				difference.distributed_over.push({
					invoice_id: target.invoice.id,
					invoice_number: target.invoice.invoice_number,
					issue_date: target.invoice.issue_date,
					amount: share,
				});
				p.ops.push({
					kind: 'insert_invoice_adjustment',
					invoice_id: target.invoice.id,
					type: 'correction',
					amount_diff: round2(p.toContract(share, item.currency, target.invoice.issue_date ?? p.effective)),
					notes: `Corrección de "${item.product_name}": parte ${index + 1} de ${targets.length} de la diferencia con lo ya emitido (${issued
						.map((row) => row.invoice_number ?? row.issue_date)
						.join(', ')})`,
				});
			}
			p.warn('issued_difference_distributed', issuedDifferenceSentence(difference, subject));
		}
	}
	for (const { invoice, line, values, target } of candidates) {
		const unchanged =
			values.quantity === num(line.quantity) &&
			values.unit_price === num(line.unit_price) &&
			values.subtotal === num(line.subtotal) &&
			values.discount_pct === num(line.discount_pct);

		if (unchanged && !target) continue;
		const tax = round2((values.subtotal * invoice.tax_rate) / 100);

		p.updateLine(
			invoice,
			line,
			{
				quantity: values.quantity,
				unit_price: values.unit_price,
				discount_pct: values.discount_pct,
				subtotal: values.subtotal,
				tax_amount: tax,
				total: round2(values.subtotal + tax),
				pricing_breakdown: values.pricing_breakdown,
			},
			target ? 'línea corregida con su parte de la diferencia emitida' : 'línea corregida'
		);
	}

	return difference;
}

/**
 * Job diario `contracts-extend-horizon`: períodos por delante que siempre tienen factura los ítems sin término (B2, decisión 01-10).
 * **Fijo por sistema** (calendario rodante tipo ERP; Domi 03-10: no es configurable por holding).
 */
export const HORIZON_PERIODS_AHEAD = 12;
export const HORIZON_EXTENDED = 'HORIZON_EXTENDED';

/** ¿El ítem tiene una pausa abierta (sin fin) programada o activa? (§9.3.3: no se le generan facturas hasta reanudar). */
const hasOpenPause = (ctx: ChangeContext, itemId: string) =>
	(ctx.pauses ?? []).some(
		(pause) => pause.contract_item_id === itemId && !pause.pause_end && (pause.status === 'active' || pause.status === 'scheduled')
	);

/**
 * Fin del horizonte de un ítem sin término: fin del período n.º `HORIZON_PERIODS_AHEAD` contado desde el que contiene `today` (con su
 * frecuencia y su ciclo). null si el ítem aún no tiene períodos.
 */
export function horizonEndOf(item: ChangeItemRow, contractAnchor: number, today: string): string | null {
	const months = BILLING_FREQUENCY_MONTHS[(item.billing_frequency ?? 'Mensual') as BillingFrequency] ?? 1;
	const base = item.start_date && item.start_date > today ? item.start_date : today;
	const far = addDays(addMonths(base, (HORIZON_PERIODS_AHEAD + 2) * months), -1);
	const periods = itemPeriods(
		{ ...engineShape(item), end_date: far, term_months: monthsCeil(item.start_date ?? base, far) },
		anchorOfItem(item, contractAnchor)
	).filter((period) => period.period_end >= today);

	return periods[HORIZON_PERIODS_AHEAD - 1]?.period_end ?? periods.at(-1)?.period_end ?? null;
}

/**
 * `contracts-extend-horizon` (job diario, decisión de Domi 01-10): el generador factura los ítems sin término solo `HORIZON_PERIODS_AHEAD`
 * períodos desde su inicio; cada día, por contrato Activo, los recurrentes sin término vivos (sin churn, sin renovar, no espejos de baja, sin
 * pausa abierta) reciben las Por Emitir que faltan para tener siempre `HORIZON_PERIODS_AHEAD` (12, fijo) períodos desde hoy. Solo
 * extiende **hacia adelante** desde el último día facturado (nunca rellena huecos: una factura cancelada a propósito no vuelve), con el mismo generador que la reactivación
 * (`restoreItemBilling`) y la fusión con la Por Emitir del mes (`mergeTarget`). Idempotente: con el horizonte completo devuelve null. Sin
 * cambios de ítems ni devengo. Evento `HORIZON_EXTENDED` (uno por contrato y corrida, solo si creó algo).
 */
export function planHorizonExtension(ctx: ChangeContext): ChangePlan | null {
	const today = ctx.today;
	const p = new Planner(
		ctx,
		{ effective_date: today, origin: { type: 'manual' }, change: { type: 'item_add' } } as ContractChangeRequestDto,
		'item_add'
	);
	const anchor = anchorDayOf(ctx.contract, ctx.items);
	const extended: Array<{ item_id: string; product_name: string | null; from: string; until: string }> = [];
	const restored: PreviewInvoice[] = [];

	for (const item of ctx.items) {
		if (
			!item.start_date ||
			!isIndefiniteItem({ ...item, term_months: item.term_months ?? null }) ||
			item.churn_date ||
			item.renewed_by_item_id ||
			REMOVAL_CATEGORIES.has(item.categoria ?? '') ||
			hasOpenPause(ctx, item.id)
		)
			continue;
		const until = horizonEndOf(item, anchor, today);

		if (!until) continue;
		const lastCovered = ctx.invoices
			.filter(
				(invoice) => invoice.status !== 'Cancelada' && invoice.is_active && !invoice.voided && !/^(NC|ND)$/i.test(invoice.document_type ?? '')
			)
			.flatMap((invoice) => invoice.lines)
			.filter((line) => line.contract_item_id === item.id && line.billing_period_end)
			.map((line) => line.billing_period_end!)
			.sort()
			.at(-1);
		const from = lastCovered ? addDays(lastCovered, 1) : item.start_date;

		if (from > until) continue;
		const invoices = p.restoreItemBilling(item, from, new Set(), { until, note: 'horizonte' });

		if (!invoices.length) continue;
		restored.push(...invoices);
		extended.push({ item_id: item.id, product_name: item.product_name, from, until });
	}
	if (!restored.length) return null;
	p.addRestoredInvoices(restored);
	// Sin cambio de ítems: el devengo no se reconstruye.
	p.rsmFromMonth = null;
	const created = p.createdInvoices.length;
	const merged = p.updatedInvoices.length;
	const names = [...new Set(extended.map((entry) => `"${entry.product_name ?? 'Producto'}"`))].join(', ');
	const until = extended
		.map((entry) => entry.until)
		.sort()
		.at(-1)!;

	return p.finish({
		type: HORIZON_EXTENDED,
		subtype: null,
		title: 'Facturas por emitir extendidas (ítems sin término)',
		description: `Se generaron las facturas por emitir de ${names} hasta el ${until}${created ? ` (${created} nueva${created === 1 ? '' : 's'}` : ' ('}${
			created && merged ? ', ' : ''
		}${merged ? `${merged} sumada${merged === 1 ? '' : 's'} a una por emitir del mes` : ''})`,
		amount_delta: 0,
		items_affected: extended.map((entry) => entry.item_id),
		metadata: {
			change_type: 'horizon_extension',
			job: 'contracts-extend-horizon',
			created_by_system: true,
			periods_ahead: HORIZON_PERIODS_AHEAD,
			horizon_until: until,
			items: extended,
		},
	});
}

/** Preview sin cambios con bloqueos (p. ej. `index_value_missing` al materializar un pacto sin dato del índice). */
export function blockedPreview(ctx: ChangeContext, req: ContractChangeRequestDto, blockers: ChangeBlocker[]): ChangePreview {
	const p = new Planner(ctx, req, req.change.type as ChangeType);

	for (const blocker of blockers) p.block(blocker.code, blocker.message, blocker.next_step);

	return p.finish({ type: 'BLOCKED', subtype: null, title: '', description: '', amount_delta: 0, items_affected: [] }).preview;
}

// ------------------------------------------------------------------ entrada única

/** Validaciones de forma previas al contexto (400): tipo construido, fecha, cotización, lista de ítems según tipo. */
export function validateChangeRequest(req: ContractChangeRequestDto): void {
	const errors: FieldError[] = [];
	const deferred = deferredMessage(req.change?.type ?? '');

	if (deferred) errors.push({ field: 'change.type', message: deferred });
	else if (!(CHANGE_TYPES as readonly string[]).includes(req.change?.type ?? ''))
		errors.push({ field: 'change.type', message: 'Tipo de cambio inválido' });
	if (req.change?.apply_to_pending === true && req.change.type !== 'billing_conditions')
		errors.push({ field: 'apply_to_pending', message: 'apply_to_pending solo aplica a billing_conditions con cambio de condiciones de factura' });
	if (req.origin?.type === 'quote' && !req.origin.quote_id) errors.push({ field: 'origin.quote_id', message: 'Indica la cotización de origen' });
	if (req.origin?.type === 'renewal_proposal') {
		if (!req.origin.event_id) errors.push({ field: 'origin.event_id', message: 'Indica la propuesta de renovación que se confirma' });
		if (req.change?.type !== 'renewal')
			errors.push({ field: 'origin.type', message: 'Una propuesta de renovación se confirma con change.type = renewal' });
	}
	const withItems: string[] = ['item_remove', 'renewal', 'item_add', 'item_change', 'item_update', 'price_model_change'];

	if (withItems.includes(req.change?.type ?? '') && (!Array.isArray(req.change.items) || !req.change.items.length)) {
		errors.push({ field: 'change.items', message: 'Indica al menos un ítem' });
	}
	if (errors.length) throw validationException(errors);
}

/**
 * Mismo cálculo para preview y aplicar. Lanza 400 (`errors[{ field, message }]`) si el pedido está mal formado. `options` = pacto que se
 * materializa (`…/scheduled-changes/:changeId/apply`), nunca del body.
 */
export function planChange(ctx: ChangeContext, req: ContractChangeRequestDto, options: PlanOptions = {}): ChangePlan {
	validateChangeRequest(req);
	switch (req.change.type as ChangeType) {
		case 'billing_conditions':
			return planBillingConditions(ctx, req);
		case 'change_entity':
			return planChangeEntity(ctx, req);
		case 'item_remove':
			return planRemove(ctx, req);
		case 'contract_cancel':
			return planCancel(ctx, req);
		case 'renewal':
			return planRenewal(ctx, req, options);
		case 'item_add':
			return planItemAdd(ctx, req);
		case 'item_change':
			return planItemChange(ctx, req, options);
		case 'multicurrency':
			return planMulticurrency(ctx, req);
		case 'reactivate':
			return planReactivate(ctx, req);
		case 'pause':
			return planPause(ctx, req);
		case 'resume':
			return planResume(ctx, req);
		case 'item_update':
			return planItemUpdate(ctx, req);
		case 'price_model_change':
			return planPriceModelChange(ctx, req);
		case 'scheduled_change_revert':
			return planScheduledChangeRevert(ctx, req, options);
	}
}

// ------------------------------------------------------------------ revertir un cambio programado aplicado (usuarias 13-11)

const REVERT_NOTE = 'Reversión de un cambio programado';

/**
 * `scheduled_change_revert` (pedido de las usuarias 13-11): deshace un cambio programado ya aplicado, también si ya se facturó, sin
 * registrar un downsell. Solo desde `…/scheduled-changes/:changeId/revert` (`options.revert` trae el cambio y los ítems que creó su
 * aplicación, leídos del evento). Por cada ítem de ajuste (UPSELL / DOWNSELL colgado de su ítem) que creó el cambio:
 * - **Por Emitir**: se quita la línea del ajuste (ajuste con línea propia) o se rehacen las líneas del grupo desde el inicio del ajuste
 *   (ajuste neto: reducción);
 * - **emitidas** que lo incluyen: NC espejo completa → la emitida y la NC quedan Canceladas (regla del 12-10) y el generador crea la Por
 *   Emitir del mismo período sin el ajuste;
 * - el ítem de ajuste se borra (después de la NC: `delete_reverted_item`), el MRR vuelve y el RSM se reconstruye desde su mes.
 * El cambio queda `cancelled` con motivo "Revertido: …" (no hay estado nuevo en la base) y el evento que lo aplicó recibe
 * `metadata.reversed_by`. Una renovación aplicada con el cambio no se deshace: solo se quita su ajuste.
 * Bloqueos: período cerrado, emitida Pagada, con documento electrónico, con NC parcial previa o con consumo registrado; ajuste ya
 * renovado; grupo con otra reducción o con modelo de precio (ajuste neto); plazo / frecuencia (no crean un ajuste).
 */
export function planScheduledChangeRevert(ctx: ChangeContext, req: ContractChangeRequestDto, options: PlanOptions = {}): ChangePlan {
	const p = new Planner(ctx, req, 'scheduled_change_revert');
	const revert = options.revert;
	const pact = revert ? ((ctx.scheduled_changes ?? []).find((row) => row.id === revert.scheduled_change_id) ?? null) : null;
	const label = (invoice: ChangeInvoiceRow) => invoice.invoice_number ?? `del ${invoice.issue_date ?? invoice.id}`;
	const created = new Set(revert?.item_ids ?? []);
	const adjustments = ctx.items.filter(
		(item) => created.has(item.id) && Boolean(item.related_item_id) && (item.categoria === 'UPSELL' || item.categoria === 'DOWNSELL')
	);
	const adjustmentIds = new Set(adjustments.map((item) => item.id));
	const restore: Array<{ item: ChangeItemRow; from: string; through?: string }> = [];
	const voided = new Set<string>();
	let mrrDelta = 0;

	p.assertState();
	if (!revert) p.block('revert_from_scheduled_change', 'Un cambio programado se revierte desde su fila en el contrato');
	else if (!pact || pact.status !== 'applied')
		p.block(
			'scheduled_change_not_applied',
			`El cambio programado no está aplicado (${pact?.status ?? 'no existe'}): no hay nada que revertir`,
			pact?.status === 'scheduled' ? 'Un cambio que todavía no se aplica se cancela' : null
		);
	else if (pact.kind === 'term' || pact.kind === 'billing_frequency')
		p.block(
			'revert_not_supported',
			'Un cambio de plazo o de frecuencia no se revierte así: reemplazó el ítem por uno nuevo',
			'Usa "Cambiar frecuencia o plazo" para volver a las condiciones anteriores'
		);
	else if (!adjustments.length)
		p.block(
			'nothing_to_revert',
			'No encontramos el ajuste que creó este cambio: puede que no haya cambiado el valor o que el ajuste ya no exista',
			'Revisa los ítems del contrato; si hace falta, usa "Cambiar precio o cantidad"'
		);

	/** Emitida que incluye el ajuste: NC espejo completa (quedan Canceladas las dos) y sus demás líneas se vuelven a facturar. */
	const voidIssued = (invoice: ChangeInvoiceRow) => {
		if (voided.has(invoice.id)) return;
		voided.add(invoice.id);
		const stop = (code: string, why: string, next: string) =>
			p.block(code, `La factura ${label(invoice)} ${why}: no se anula con la reversión`, next);

		if (invoice.status === 'Pagada')
			return stop('invoice_paid', 'ya está pagada', 'Corrige con una nota de crédito y usa "Cambiar precio o cantidad" hacia adelante');
		if (invoice.electronic)
			return stop('invoice_electronic', 'tiene documento electrónico emitido', 'Anúlala con su nota de crédito electrónica y después revierte');
		if (invoice.lines.some((line) => num(line.previously_credited) > 0))
			return stop('invoice_partially_credited', 'ya tiene una nota de crédito parcial', 'Anula la factura desde su vista y después revierte');
		if (invoice.lines.some(isConsumptionLine))
			return stop('invoice_with_consumption', 'lleva consumo registrado', 'Anula la factura desde su vista y después revierte');
		const loose = invoice.lines.filter((line) => !line.contract_item_id);

		if (loose.length)
			p.warn(
				'lines_without_item',
				`La factura ${label(invoice)} tiene ${loose.length === 1 ? 'una línea que no es' : `${loose.length} líneas que no son`} de un ítem del contrato: no se ${loose.length === 1 ? 'rehace' : 'rehacen'} en la factura nueva`
			);
		p.ops.push({
			kind: 'credit_note',
			mirrors: invoice,
			lines: invoice.lines.map((line) => ({ line, ratio: 1, period_start: line.billing_period_start ?? invoice.issue_date ?? p.effective })),
			note: `NC de anulación por reversión de un cambio programado; factura original ${invoice.invoice_number ?? invoice.id}`,
		});
		p.creditNotes.push({
			mirrors_invoice_id: invoice.id,
			mirrors_invoice_number: invoice.invoice_number,
			total: round2(invoice.lines.reduce((sum, line) => sum + line.subtotal, 0) * (1 + invoice.tax_rate / 100)),
			currency: invoice.invoice_currency,
			fx: invoice.fx,
		});
		if (hasErpDraft(invoice))
			p.warn(
				'erp_credit_note_pending',
				`La factura ${label(invoice)} ya está en el ERP: queda Cancelada aquí y su nota de crédito se genera en el ERP`
			);
		for (const line of invoice.lines) {
			const item = line.contract_item_id ? ctx.items.find((row) => row.id === line.contract_item_id) : null;

			if (!item || adjustmentIds.has(item.id) || !line.billing_period_start || !line.billing_period_end) continue;
			if (item.categoria === 'DOWNSELL')
				p.block(
					'revert_needs_manual',
					`La factura ${label(invoice)} incluye una reducción de "${item.product_name}": no se puede rehacer sola`,
					'Anula la factura desde su vista y usa "Cambiar precio o cantidad"'
				);
			else restore.push({ item, from: line.billing_period_start, through: line.billing_period_end });
		}
		// Desde aquí no cubre sus días: el generador los vuelve a facturar.
		invoice.voided = true;
	};

	for (const adjustment of p.blockers.length ? [] : adjustments) {
		const parent = ctx.items.find((row) => row.id === adjustment.related_item_id);
		const start = adjustment.start_date ?? p.effective;

		if (!parent) continue;
		if (adjustment.renewed_by_item_id || adjustment.churn_date) {
			p.block(
				'adjustment_closed',
				`El ajuste de "${adjustment.product_name}" ya ${adjustment.churn_date ? 'tiene una baja' : 'se renovó junto con su producto'}: no se revierte`,
				'Usa "Cambiar precio o cantidad" sobre el ítem vigente'
			);
			continue;
		}
		p.assertOpenPeriod(start, `El inicio del ajuste de "${adjustment.product_name}"`);
		const siblings = ctx.items.filter((row) => row.related_item_id === parent.id && !adjustmentIds.has(row.id) && !row.churn_date);
		const groupIds = new Set([parent.id, adjustment.id, ...siblings.map((row) => row.id)]);
		const ownLines = ctx.invoices.some((invoice) => invoice.lines.some((line) => line.contract_item_id === adjustment.id));
		// Línea única desde el 29-11: el ajuste puede no tener línea propia en ninguna factura, o tenerla solo en un tramo (días de un período
		// ya emitido o empezado) y estar fundido en la línea del producto en los períodos siguientes.
		const mergedSomewhere = ctx.invoices.some(
			(invoice) =>
				isEditablePending(invoice) &&
				invoice.lines.some((line) => line.contract_item_id === parent.id && (line.billing_period_start ?? '') >= start) &&
				!invoice.lines.some((line) => line.contract_item_id === adjustment.id)
		);
		// Reducción (o ajuste fundido en la línea del ítem): las líneas del grupo llevan el valor neto → se rehacen desde el inicio del ajuste.
		const net = adjustment.categoria === 'DOWNSELL' || !ownLines || mergedSomewhere;
		const inScope = (line: ChangeInvoiceLineRow) =>
			net
				? Boolean(line.contract_item_id && groupIds.has(line.contract_item_id) && (line.billing_period_start ?? '') >= start)
				: line.contract_item_id === adjustment.id;

		p.assertNoUnified(net ? groupIds : new Set([adjustment.id]), start);
		if (net) {
			const spec = priceSpecFromRow(parent.raw);

			if (siblings.some((row) => row.categoria === 'DOWNSELL') || (spec && !isStandardFixed(spec))) {
				p.block(
					'revert_needs_manual',
					`"${parent.product_name}" tiene ${spec && !isStandardFixed(spec) ? 'un modelo de precio' : 'otra reducción vigente'}: sus facturas no se pueden rehacer solas`,
					'Usa "Cambiar precio o cantidad" para volver al valor anterior'
				);
				continue;
			}
		}
		for (const invoice of ctx.invoices) {
			const lines = invoice.lines.filter(inScope);

			if (!lines.length) continue;
			if (isEditablePending(invoice)) {
				if (p.skipPartial(invoice)) continue;
				if (net && lines.some(isConsumptionLine)) {
					p.block(
						'invoice_with_consumption',
						`La factura ${label(invoice)} lleva consumo registrado de "${parent.product_name}": no se rehace sola`,
						'Usa "Cambiar precio o cantidad" para volver al valor anterior'
					);
					continue;
				}
				for (const line of lines) p.deleteLine(invoice, line);
			} else if (isIssued(invoice)) voidIssued(invoice);
		}
		if (net) for (const item of [parent, ...siblings]) restore.push({ item, from: start });
		p.ops.push({ kind: 'delete_reverted_item', item_id: adjustment.id });
		p.itemsAfter = p.itemsAfter.filter((row) => row.id !== adjustment.id);
		mrrDelta -= p.toContract(itemMonthly(adjustment), adjustment.currency, start);
		p.touchRsm(start);
	}
	if (!p.blockers.length) {
		// Un ítem que se rehace completo desde una fecha no necesita además sus tramos por factura anulada.
		const open = new Map<string, string>();

		for (const entry of restore)
			if (!entry.through && (!open.has(entry.item.id) || entry.from < open.get(entry.item.id)!)) open.set(entry.item.id, entry.from);
		const seen = new Set<string>();
		const runs = restore.filter((entry) => {
			const from = open.get(entry.item.id);
			const key = `${entry.item.id}:${entry.from}:${entry.through ?? ''}`;

			if (seen.has(key) || (entry.through ? from !== undefined && entry.from >= from : entry.from !== from)) return false;
			seen.add(key);

			return true;
		});

		p.addRestoredInvoices(
			runs.flatMap((entry) =>
				p.restoreItemBilling(entry.item, entry.from, new Set(), { through: entry.through, note: 'sin el ajuste revertido' })
			),
			'se rehace sin el ajuste'
		);
		p.closeHeaders(REVERT_NOTE);
		p.contractSet.total_value = totalValue(p.itemsAfter, p.conversion());
		if (pact)
			p.ops.push({
				kind: 'update_scheduled_change',
				id: pact.id,
				set: { status: 'cancelled', status_reason: `Revertido: ${req.reason ?? ''}`.trim() },
			});
		if (revert?.event_id) p.ops.push({ kind: 'mark_events_reversed', event_ids: [revert.event_id] });
	}
	p.mrrDelta = round2(mrrDelta);
	p.extras.reverted_change = {
		scheduled_change_id: revert?.scheduled_change_id ?? null,
		kind: pact?.kind ?? null,
		items: adjustments.map((item) => ({
			item_id: item.id,
			product_name: item.product_name,
			categoria: item.categoria ?? null,
			monthly_price: itemMonthly(item),
			start_date: item.start_date ?? null,
			currency: item.currency ?? null,
		})),
		invoices_voided: [...voided].map((id) => {
			const invoice = ctx.invoices.find((row) => row.id === id)!;

			return { id, invoice_number: invoice.invoice_number, issue_date: invoice.issue_date };
		}),
	};
	const names = [...new Set(adjustments.map((item) => item.product_name).filter(Boolean))].join(', ');

	return p.finish({
		type: 'SCHEDULED_CHANGE_REVERTED',
		subtype: pact?.kind ?? null,
		title: 'Cambio programado revertido',
		description: `Se revirtió el cambio programado${names ? ` de ${names}` : ''}: MRR ${mrrDelta >= 0 ? '+' : ''}${money(mrrDelta)}${
			voided.size
				? ` · ${voided.size === 1 ? '1 factura emitida anulada' : `${voided.size} facturas emitidas anuladas`} y vuelta a dejar por emitir sin el ajuste`
				: ''
		}${req.reason ? `. Motivo: ${req.reason}` : ''}`,
		amount_delta: round2(mrrDelta),
		items_affected: [...new Set(adjustments.map((item) => item.related_item_id!).filter(Boolean))],
		metadata: {
			scheduled_change_id: revert?.scheduled_change_id ?? null,
			reverted_event_id: revert?.event_id ?? null,
			removed_item_ids: [...adjustmentIds],
			voided_invoice_ids: [...voided],
		},
	});
}

/** Estado del ítem hoy, para la respuesta (mismo criterio que el 360). */
export const itemStatusToday = (item: ChangeItemRow, today: string) => deriveItemStatus(item, today);
