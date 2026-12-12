/**
 * Materializar un ajuste pactado (`…/scheduled-changes/:changeId/apply`, spec modificaciones §9.3.6): arma el pedido de modificación
 * (`renewal` / `item_change`) con el valor del pacto. Las filas (lectura, validación, INSERT) viven en `scheduled-change-rows.ts`.
 */
import { addDays, nextPeriodStart } from './billing-engine';
import {
	anchorDayOf,
	anchorOfItem,
	type ChangeBlocker,
	type ChangeContext,
	type ChangeItemRow,
	currentListPrice,
	engineShape,
	indexVariation,
	isIssued,
	itemMonthly,
	type PlanOptions,
	roundPactUnit,
} from './contract-changes';
import { buildItemGroups, productLineAt } from './contract-items';
import { priceSpecFromRow } from './price-rows';
import { isStandardFixed } from './pricing-engine';
import { frequencyOfMonths, type ScheduledChangeRow } from './scheduled-change-rows';

import type { ContractChangeRequestDto } from './dtos/contract-changes.dto';
import type { ApplyScheduledChangeDto } from './dtos/contract-scheduled-changes.dto';

const toNumber = (value: unknown) => Number(value ?? 0) || 0;
/** Ítem tarifado por un modelo de precio (no estándar fijo): un reajuste porcentual del unitario no le aplica. */
export const hasPriceModel = (item: Pick<ChangeItemRow, 'raw'>) => {
	const spec = priceSpecFromRow(item.raw);

	return Boolean(spec && !isStandardFixed(spec));
};
const REMOVAL_CATEGORIES = new Set(['CHURN', 'DOWNSELL']);

// ------------------------------------------------------------------ materializar un pacto (apply)

/** Ítem vivo que hoy representa al ítem del pacto (sigue la cadena de renovaciones `renewed_by_item_id`). */
export function currentItemOf(items: ChangeItemRow[], itemId: string): ChangeItemRow | null {
	let item = items.find((row) => row.id === itemId) ?? null;
	const seen = new Set<string>();

	while (item?.renewed_by_item_id && !seen.has(item.id)) {
		seen.add(item.id);
		item = items.find((row) => row.id === item!.renewed_by_item_id) ?? item;
		if (seen.has(item.id)) break;
	}

	return item;
}

/** Fecha del pacto que toca aplicar: `on_date` = su fecha; `every_n_months` = la próxima; `on_renewal` = null. */
export const pactDate = (pact: ScheduledChangeRow): string | null =>
	pact.trigger === 'on_date' ? pact.effective_date : pact.trigger === 'every_n_months' ? (pact.next_effective_date ?? pact.anchor_date) : null;

export const DUPLICATE_PACT_CODE = 'duplicate_pact_same_group';
export const ITEM_ENDED_CODE = 'item_ended';

/**
 * Reajuste repetido (11-12, Aragón CTR-2026-108 y S06664): otro cambio programado del contrato **ya aplicado** que es el mismo cambio
 * (tipo, valor y fecha) y alcanzó al producto de `itemId`. Mismo producto = misma cadena de renovaciones (`productLineAt`): no importa en
 * cuál de sus ítems quedó guardado cada uno; dos ítems madre del mismo producto son productos distintos y cada uno lleva el suyo. Un cambio
 * de alcance contrato alcanza a los ítems que tocó al aplicarse (`applied_item_ids`; sin ese dato, a todos). Revertido o cancelado ya no
 * cuenta. "Al renovar" no se compara: el reajuste de una renovación no es el de la siguiente.
 */
export function appliedTwinOf(
	items: ChangeItemRow[],
	pacts: ScheduledChangeRow[],
	pact: { id?: string | null; kind: string; value: number; date: string | null },
	itemId: string
): ScheduledChangeRow | null {
	if (!pact.date) return null;
	const rootOf = (id: string) => productLineAt(items, id, pact.date!)?.chain_ids[0] ?? id;
	const root = rootOf(itemId);

	return (
		pacts.find((row) => {
			if (row.id === pact.id || row.status !== 'applied' || row.trigger === 'on_renewal' || row.kind !== pact.kind) return false;
			if (Math.abs(toNumber(row.value) - toNumber(pact.value)) > 1e-9 || (row.effective_date ?? row.next_effective_date) !== pact.date)
				return false;
			const reached = row.applied_item_ids?.length ? row.applied_item_ids : row.contract_item_id ? [row.contract_item_id] : null;

			return !reached || reached.some((id) => rootOf(id) === root);
		}) ?? null
	);
}

export type PactApplication =
	| { request: ContractChangeRequestDto; options: PlanOptions; blockers: [] }
	| { request: ContractChangeRequestDto; options: PlanOptions; blockers: ChangeBlocker[] };

/**
 * Pedido de modificación que materializa un pacto (`…/scheduled-changes/:changeId/apply`): `on_renewal` → `renewal` de sus ítems (el
 * plan aplica el pacto con su valor o el pedido); precio/cantidad/índice en fecha → `item_change` desde el **próximo inicio de período**
 * del ítem en o después de la fecha del pacto (reajuste sin prorrateo); plazo/frecuencia → `item_change` con `billing_frequency` /
 * `term_months` (§9.3.7). Índice sin dato → blocker `index_value_missing` (el preview lo muestra; no se aplica en silencio).
 */
export function pactApplication(ctx: ChangeContext, pact: ScheduledChangeRow, dto: ApplyScheduledChangeDto): PactApplication {
	const anchor = anchorDayOf(ctx.contract, ctx.items);
	const live = ctx.items.filter(
		(item) =>
			item.is_recurring !== false &&
			!REMOVAL_CATEGORIES.has(item.categoria ?? '') &&
			!item.churn_date &&
			!item.renewed_by_item_id &&
			item.start_date
	);
	// Alcance contrato con reajuste de precio: los ítems con modelo de precio (tramos, paquete, consumo medido) quedan fuera; su valor
	// sale de su tarifa, no de un unitario, y se ajusta editando el precio del ítem.
	const priceKind = pact.kind === 'percent_uplift' || pact.kind === 'index' || pact.kind === 'new_unit_price';
	const targets = pact.contract_item_id
		? [currentItemOf(ctx.items, pact.contract_item_id)].filter((item): item is ChangeItemRow => Boolean(item))
		: live.filter((item) => !item.related_item_id && !(priceKind && pact.trigger !== 'on_renewal' && hasPriceModel(item)));
	const base = { origin: { type: 'manual' as const }, reason: dto.reason?.trim() || `Cambio programado (${pact.kind})`, notes: dto.notes };
	const override = dto.value === null || dto.value === undefined ? null : Number(dto.value);
	const options = (value: number): PlanOptions => ({
		scheduled_change: {
			id: pact.id,
			value,
			kind: pact.kind,
			trigger: pact.trigger,
			effective_date: pactDate(pact),
			interval_months: pact.interval_months,
		},
	});

	const onRenewal = pact.trigger === 'on_renewal';
	const blockers: ChangeBlocker[] = [];
	const nameOf = (item: ChangeItemRow) => `"${item.product_name ?? 'Producto'}"`;
	// Ítems que terminaron sin renovarse ni registrar su baja (S07273, 11-12): ya no facturan, así que no reciben el cambio. En un cambio de
	// alcance contrato quedan fuera y el resto se ajusta (antes el contrato entero fallaba con "no está vigente a la fecha efectiva"); el
	// guardado sobre uno de ellos se bloquea con el motivo. Se mide a hoy: un ítem que termina antes de la fecha del cambio pero todavía
	// corre espera a su renovación, como siempre.
	// Rige también "en la renovación" (soporte 11-12, S07273): aplicar el pacto renovaba hacia atrás los ítems terminados (desde el día
	// siguiente a su fin, con la factura de puesta al día). Un producto terminado se renueva a propósito desde Renovar, y ahí la renovación
	// toma sus pactos `on_renewal` en el mismo acto.
	const ended = targets.filter((item) => productLineAt(ctx.items, item.id, ctx.today)?.ended);

	if (ended.length && (pact.contract_item_id || ended.length === targets.length))
		blockers.push({
			code: ITEM_ENDED_CODE,
			message: `${[...new Set(ended.map(nameOf))].join(', ')} terminó el ${ended
				.map((item) => item.end_date)
				.sort()
				.at(-1)} y no se renovó: ${onRenewal ? 'aplicar este cambio lo renovaría hacia atrás' : 'no queda período por cambiar'}`,
			next_step: onRenewal
				? 'Renueva el producto desde Renovar (este cambio se aplica en ese mismo paso) o registra su baja'
				: 'Renueva el producto o registra su baja; después cancela este cambio programado o vuelve a aplicarlo',
		});
	else for (const item of ended) targets.splice(targets.indexOf(item), 1);
	if (onRenewal) {
		return {
			request: {
				...base,
				effective_date: dto.effective_date ?? ctx.today,
				change: { type: 'renewal', items: targets.map((item) => ({ item_id: item.id })) },
			},
			options: options(override ?? pact.value),
			blockers,
		};
	}
	const date = pactDate(pact) ?? ctx.today;
	// Reajuste repetido: el mismo cambio (tipo, valor y fecha) ya aplicado al mismo producto no se vuelve a aplicar. En alcance contrato los
	// productos que ya lo recibieron quedan fuera y el resto se ajusta; si no queda ninguno, se bloquea.
	const twinOf = (item: ChangeItemRow) =>
		appliedTwinOf(ctx.items, ctx.scheduled_changes ?? [], { id: pact.id, kind: pact.kind, value: pact.value, date: pactDate(pact) }, item.id);
	const repeated = blockers.length ? [] : targets.filter((item) => twinOf(item));

	if (repeated.length && repeated.length === targets.length)
		blockers.push({
			code: DUPLICATE_PACT_CODE,
			message: `Este mismo cambio (${pact.kind === 'percent_uplift' ? `${pact.value} %` : pact.value}, desde el ${date}) ya se aplicó a ${[...new Set(repeated.map(nameOf))].join(', ')}: aplicarlo otra vez lo duplicaría`,
			next_step: 'Cancela este cambio programado. Si el que ya se aplicó no corresponde, reviértelo primero',
		});
	else for (const item of repeated) targets.splice(targets.indexOf(item), 1);
	// Lo ya facturado no se ajusta (Domi 13-11): si el período del mes pedido ya está emitido (facturación anticipada de varios meses), el
	// cambio rige desde el día siguiente al último período emitido del ítem, sin cobrar diferencias de lo emitido.
	const issuedUntil = (item: ChangeItemRow) => {
		const ids = new Set([item.id, ...ctx.items.filter((row) => row.related_item_id === item.id).map((row) => row.id)]);

		return (
			ctx.invoices
				.filter(isIssued)
				.flatMap((invoice) => invoice.lines)
				.filter((line) => line.contract_item_id && ids.has(line.contract_item_id))
				.map((line) => line.billing_period_end ?? '')
				.sort()
				.reverse()[0] ?? null
		);
	};
	const effectiveFor = (item: ChangeItemRow) => {
		if (dto.effective_date) return dto.effective_date;
		const base =
			item.start_date && item.start_date >= date
				? item.start_date
				: (nextPeriodStart(engineShape(item), anchorOfItem(item, anchor), date) ?? date);
		const issued = issuedUntil(item);

		return issued && base <= issued ? addDays(issued, 1) : base;
	};
	// Renovación automática 30 días antes del fin (Domi 13-11): el ítem ya renovado sigue facturando hasta su fin. Si le queda un período
	// que parte en o después de la fecha del pacto, el cambio también le aplica (además del ítem de la renovación).
	const successors = new Set(targets.map((item) => item.id));
	const renewedInForce = ctx.items.filter((item) => {
		if (!item.renewed_by_item_id || item.is_recurring === false || item.churn_date || item.related_item_id || !item.start_date) return false;
		if (REMOVAL_CATEGORIES.has(item.categoria ?? '')) return false;
		const head = currentItemOf(ctx.items, item.id);

		return Boolean(head && successors.has(head.id) && item.end_date && effectiveFor(item) <= item.end_date);
	});

	targets.unshift(...renewedInForce);
	const effective = targets.map(effectiveFor).sort()[0] ?? date;
	// "Desde el mes" (Domi 13-11): cada ítem toma el cambio desde su propio inicio de período; el pedido lleva la fecha más temprana.
	const itemDates = Object.fromEntries(targets.map((item) => [item.id, effectiveFor(item)]));
	let applied = override ?? pact.value;
	const items = targets.map((item) => {
		const group = buildItemGroups(ctx.items, itemDates[item.id]).find((row) => row.item_ids.includes(item.id));
		const quantity = group?.quantity ?? toNumber(item.quantity);
		const mrr = group?.mrr ?? itemMonthly(item);
		// La base del reajuste es el precio vigente del producto como dato (29-11, Aragón CTR-2026-108): el unitario del ítem o el que dejó
		// el último ajuste de precio. MRR ÷ cantidad queda como último recurso (el MRR guardado va a 2 decimales: 6,34 ÷ 6 no es 1,056).
		const vigente = currentListPrice(ctx.items, item, { quantity, mrr, item_ids: group?.item_ids ?? [item.id] }, itemDates[item.id]);
		const pct = vigente.pct;
		const unit = vigente.unit;
		// Unitario de lista y descuento % del ítem, los dos explícitos (regla del pedido de `item_change`: con descuento, la API lo exige).
		const ref: Record<string, unknown> = {
			item_id: item.id,
			quantity,
			unit_price: Math.round(unit * 1e6) / 1e6,
			...(pct > 0 ? { discount_value: pct } : {}),
		};

		switch (pact.kind) {
			case 'quantity':
				ref.quantity = applied;
				break;
			case 'new_unit_price':
				ref.unit_price = roundPactUnit(applied, quantity, pact.rounding);
				break;
			case 'percent_uplift':
				ref.unit_price = roundPactUnit(unit * (1 + applied / 100), quantity, pact.rounding);
				break;
			case 'index': {
				const variation = override !== null ? { percent: override } : indexVariation(pact, ctx.index_series, date);

				if (!variation) {
					blockers.push({
						code: 'index_value_missing',
						message: `No hay valor publicado del índice ${pact.index_code ?? ''} para el reajuste del ${date}`.replace(/\s+/g, ' '),
						next_step: 'Espera la publicación del índice o aplica el cambio con un valor (value) explícito',
					});
					break;
				}
				applied = variation.percent;
				ref.unit_price = roundPactUnit(unit * (1 + variation.percent / 100), quantity, pact.rounding);
				break;
			}
			case 'term':
				ref.term_months = Math.round(applied);
				break;
			case 'billing_frequency':
				ref.billing_frequency = frequencyOfMonths(applied);
				break;
		}

		return ref;
	});

	return {
		request: { ...base, effective_date: effective, change: { type: 'item_change', items } },
		options: { ...options(applied), item_effective_dates: itemDates, renewed_item_ids: renewedInForce.map((item) => item.id) },
		blockers,
	};
}
