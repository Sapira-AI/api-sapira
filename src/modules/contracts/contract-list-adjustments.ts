/**
 * Reajustes en la lista de contratos: el filtro "Reajuste" (aplicado · programado · sin reajuste, con período opcional) y el dato de la
 * columna (pedido de las usuarias 30-11, Domi 15-12). Solo lectura: sale de `contract_scheduled_changes`, sin columnas nuevas.
 *
 * - **Qué cuenta como reajuste:** los cambios programados por porcentaje (`percent_uplift`) y por índice (`index`). No cuentan los de
 *   cantidad, precio fijo, plazo ni frecuencia, ni un precio cambiado a mano en Modificar contrato.
 * - **Estados:** `applied` y `scheduled`. Un cambio cancelado (incluye el revertido, que queda `cancelled`) u omitido no cuenta.
 * - **Fecha de un reajuste aplicado:** cuenta en el período si cae ahí su fecha programada **o** la fecha desde la que rige de verdad.
 *   Son distintas cuando el cambio se aplicó con otra fecha (meses ya facturados, o un año después): con las dos, "sin reajuste" nunca
 *   devuelve un contrato que ya tiene su reajuste para ese período. "En la renovación" no tiene fecha programada: rige desde el inicio
 *   del ítem que renovó; si no se puede ubicar, desde la fecha del evento.
 * - **Fecha de uno programado:** su fecha; "en la renovación", el día siguiente al fin del producto (o al próximo fin del contrato si es
 *   de todo el contrato); "cada N meses", cualquiera de sus próximas ocurrencias que caiga en el período.
 *
 * Los fragmentos usan los alias de la lista (`c` = contrato, `nx` = próximo fin de ítem) y los `$n` que entrega quien llama.
 */

export const ADJUSTMENT_FILTER_VALUES = ['applied', 'scheduled', 'none'] as const;
export type AdjustmentFilter = (typeof ADJUSTMENT_FILTER_VALUES)[number];

/** Tipos de cambio programado que son un reajuste de precio. */
export const ADJUSTMENT_KINDS = ['percent_uplift', 'index'] as const;

/** Posición (`$n`) de cada extremo del período; sin extremo, ese lado queda abierto. */
export interface AdjustmentPeriodParams {
	from?: number;
	to?: number;
}

const KINDS_SQL = ADJUSTMENT_KINDS.map((kind) => `'${kind}'`).join(', ');

const SOURCE = `FROM contract_scheduled_changes aj
		LEFT JOIN contract_items aji ON aji.id = aj.contract_item_id
		LEFT JOIN contract_items ajn ON ajn.id = aji.renewed_by_item_id
		LEFT JOIN contract_lifecycle_events aje ON aje.id = aj.applied_event_id
		WHERE aj.contract_id = c.id AND aj.kind IN (${KINDS_SQL})`;

/** Fecha programada (NULL en "en la renovación"). */
const PLANNED_DATE = `aj.effective_date`;
/** Desde cuándo rige un reajuste aplicado. */
const IN_FORCE_DATE = `(CASE WHEN aj.trigger = 'on_renewal' THEN COALESCE(ajn.start_date, aje.effective_date) ELSE COALESCE(aje.effective_date, aj.effective_date) END)`;
/** Cuándo se espera uno programado. */
const EXPECTED_DATE = `COALESCE(aj.next_effective_date, aj.effective_date,
			CASE WHEN aj.trigger = 'on_renewal' THEN COALESCE(aji.end_date, nx.next_item_end_date, c.contract_end_date) + 1 END)`;

/** `expr` dentro del período; sin período, siempre. Una fecha NULL nunca cae en un período. */
const within = (expr: string, { from, to }: AdjustmentPeriodParams): string =>
	[from ? `${expr} >= $${from}::date` : '', to ? `${expr} <= $${to}::date` : ''].filter(Boolean).join(' AND ') || 'TRUE';

/** Alguna ocurrencia de un "cada N meses" cae en el período. Sin "hasta", siempre hay una más adelante. */
const recurringWithin = ({ from, to }: AdjustmentPeriodParams): string =>
	to
		? `EXISTS (SELECT 1 FROM generate_series(aj.next_effective_date::timestamp, $${to}::date::timestamp, make_interval(months => aj.interval_months::int)) AS occ(d)
				WHERE ${from ? `occ.d >= $${from}::date` : 'TRUE'})`
		: 'TRUE';

const appliedCondition = (period: AdjustmentPeriodParams): string =>
	`(aj.status = 'applied' AND (${within(PLANNED_DATE, period)} OR ${within(IN_FORCE_DATE, period)}))`;

const scheduledCondition = (period: AdjustmentPeriodParams): string =>
	`(aj.status = 'scheduled' AND (${within(EXPECTED_DATE, period)}
			OR (aj.trigger = 'every_n_months' AND aj.next_effective_date IS NOT NULL AND aj.interval_months > 0 AND ${recurringWithin(period)})))`;

const matching = (filter: AdjustmentFilter | undefined, period: AdjustmentPeriodParams): string =>
	filter === 'applied'
		? appliedCondition(period)
		: filter === 'scheduled'
			? scheduledCondition(period)
			: `(${appliedCondition(period)} OR ${scheduledCondition(period)})`;

/**
 * Condición del `WHERE` de la lista. `applied` / `scheduled`: el contrato tiene al menos un reajuste así en el período. `none`: no
 * tiene ninguno, ni aplicado ni programado, en el período.
 */
export function adjustmentCondition(filter: AdjustmentFilter, period: AdjustmentPeriodParams = {}): string {
	return `${filter === 'none' ? 'NOT ' : ''}EXISTS (SELECT 1 ${SOURCE} AND ${matching(filter === 'none' ? undefined : filter, period)})`;
}

/**
 * Lateral `adj` de las filas: el reajuste más reciente por fecha (el que calza con el filtro, si hay; si no, entre aplicados y
 * programados) y cuántos hay. La fecha es desde cuándo rige (aplicado) o cuándo se espera (programado).
 */
export function adjustmentLateral(filter?: AdjustmentFilter, period: AdjustmentPeriodParams = {}): string {
	return `LEFT JOIN LATERAL (
		SELECT aj.status, aj.kind, aj.trigger, aj.index_code, COALESCE(aj.applied_value, aj.value) AS value,
			(CASE WHEN aj.status = 'applied' THEN ${IN_FORCE_DATE} ELSE ${EXPECTED_DATE} END)::date AS adjustment_date,
			COUNT(*) OVER () AS adjustments_count
		${SOURCE} AND ${matching(filter === 'none' ? undefined : filter, period)}
		ORDER BY adjustment_date DESC NULLS LAST, aj.created_at DESC
		LIMIT 1
	) adj ON true`;
}

export interface ContractListAdjustment {
	status: 'applied' | 'scheduled';
	kind: (typeof ADJUSTMENT_KINDS)[number];
	trigger: string | null;
	index_code: string | null;
	/** Porcentaje (o puntos sobre el índice); en uno aplicado, el valor efectivamente usado. */
	value: number | null;
	/** `YYYY-MM-DD`: desde cuándo rige (aplicado) o cuándo se espera (programado). */
	date: string | null;
	/** Cuántos reajustes calzan (este incluido). */
	count: number;
}

/** Fila de la lista → reajuste de la columna (null si el contrato no tiene). */
export function adjustmentOfRow(row: Record<string, unknown>): ContractListAdjustment | null {
	const status = row.adjustment_status;

	if (status !== 'applied' && status !== 'scheduled') return null;
	const value = row.adjustment_value === null || row.adjustment_value === undefined ? null : Number(row.adjustment_value);

	return {
		status,
		kind: row.adjustment_kind === 'index' ? 'index' : 'percent_uplift',
		trigger: typeof row.adjustment_trigger === 'string' ? row.adjustment_trigger : null,
		index_code: typeof row.adjustment_index_code === 'string' ? row.adjustment_index_code : null,
		value: value !== null && Number.isFinite(value) ? value : null,
		date: typeof row.adjustment_date === 'string' ? row.adjustment_date : null,
		count: Number(row.adjustments_count) || 1,
	};
}
