/**
 * El producto en una fecha (`productLineAt`, 11-12): primera entrega de la función única que responde "qué ítem representa a este
 * producto en la fecha X". Casos reales de SimpliRoute del reajuste de diciembre de 2026 (`docs/cambios/producto-en-una-fecha-11-12.md`):
 *
 * - **A** (CTR-2026-193, CTR-2026-194): el aumento parte el mismo día que el ítem (el de la renovación o uno nuevo). El primer período
 *   quedaba como línea aparte en la factura siguiente; ahora su línea se actualiza como las demás.
 * - **B** (CTR-2026-193): producto ya renovado y todavía vigente. El aumento de diciembre entraba como línea aparte y el MRR del evento
 *   contaba el producto dos veces (el ítem vigente y el de su renovación).
 * - **Duplicados** (Aragón CTR-2026-108, S06664): el mismo reajuste aplicado dos veces sobre el mismo producto.
 * - **Ítems terminados** (S07273): un ítem que terminó sin renovarse no bloquea el cambio del resto del contrato.
 *
 * Fixture (`contract-changes.test-fixtures.ts`): contrato CLP, ciclo día 1, facturas mensuales.
 */
import { type ChangeInvoiceRow, type ChangePlan, planChange, type ScheduledChangeRow } from './contract-changes';
import { context, invoiceRow, itemRow, LICENCIA, SOPORTE, soporteRow } from './contract-changes.test-fixtures';
import { pactApplication } from './scheduled-changes';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ops = (plan: ChangePlan, kind: string): any[] => plan.ops.filter((op) => op.kind === kind);
const inserted = (plan: ChangePlan) => ops(plan, 'insert_item').map((op) => (op as { item: Record<string, unknown> }).item);
const pick = (row: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((key) => [key, row[key]]));
const lineValues = (plan: ChangePlan) =>
	ops(plan, 'update_line').map((op) => [op.invoice_id, op.values.quantity, op.values.unit_price, op.values.subtotal]);
const pact = (overrides: Partial<ScheduledChangeRow> = {}): ScheduledChangeRow => ({
	id: 'pact-1',
	contract_item_id: null,
	group_key: null,
	parent_id: null,
	trigger: 'on_date',
	effective_date: '2026-12-01',
	anchor_date: null,
	interval_months: null,
	next_effective_date: '2026-12-01',
	kind: 'percent_uplift',
	value: 15,
	index_code: null,
	index_base_date: null,
	index_base_value: null,
	index_lag_months: 1,
	rounding: 'unit_2',
	status: 'scheduled',
	...overrides,
});
const MONTHS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
const REN = 'ren-1';
/** PATHFINDER+ 15 × 0,89 (mensual 13,35), como CTR-2026-193 (allá en UF; acá en la moneda del contrato del fixture). */
const PF = {
	product_name: 'PATHFINDER+',
	quantity: 15,
	unit_price: 0.89,
	annual_unit_price: 10.68,
	monthly_price: 13.35,
	billing_period_price: 13.35,
	price: 160.2,
	final_price: 160.2,
};
/** Ítem de 2026 ya renovado (la renovación automática corre 30 días antes del fin) y el ítem de su renovación, que parte el 01-01-2027. */
const vigente = (overrides: Parameters<typeof itemRow>[0] = {}) => itemRow({ ...PF, renewed_by_item_id: REN, ...overrides });
const renovacion = (overrides: Parameters<typeof itemRow>[0] = {}) =>
	itemRow({
		...PF,
		id: REN,
		categoria: 'RENEWAL',
		start_date: '2027-01-01',
		end_date: '2027-12-31',
		booking_date: '2026-12-01',
		renews_item_id: LICENCIA,
		...overrides,
	});
/** Facturas mensuales de un ítem en un año: una línea 15 × 0,89 por mes; emitidas hasta `issuedUntil` (mes), Por Emitir después. */
const monthly = (year: number, itemId: string, issuedUntil = 0, line: Record<string, unknown> = {}): ChangeInvoiceRow[] =>
	MONTHS.map((mm) => {
		const base = invoiceRow(mm);
		const last = new Date(Date.UTC(year, Number(mm), 0)).getUTCDate();
		const issued = Number(mm) <= issuedUntil;
		const id = `inv-${year}-${mm}`;

		return {
			...base,
			id,
			invoice_number: issued ? `F-${year}-${mm}` : null,
			status: issued ? 'Emitida' : 'Por Emitir',
			issue_date: `${year}-${mm}-01`,
			due_date: `${year}-${mm}-${last}`,
			subtotal: 13.35,
			vat: 2.54,
			amount_invoice: 13.35,
			total_invoice: 15.89,
			lines: [
				{
					...base.lines[0],
					id: `line-${year}-${mm}`,
					invoice_id: id,
					contract_item_id: itemId,
					description: `PATHFINDER+ - Periodo 01/${mm}/${year} a ${last}/${mm}/${year}`,
					quantity: 15,
					unit_price: 0.89,
					unit_price_invoice: 0.89,
					subtotal: 13.35,
					subtotal_invoice: 13.35,
					tax_amount: 2.54,
					tax_amount_invoice: 2.54,
					total: 15.89,
					total_invoice: 15.89,
					billing_period_start: `${year}-${mm}-01`,
					billing_period_end: `${year}-${mm}-${String(last).padStart(2, '0')}`,
					...line,
				},
			],
		};
	});
const apply = (ctx: ReturnType<typeof context>, row: ScheduledChangeRow) => {
	const application = pactApplication(ctx, row, {});

	return { application, plan: planChange(ctx, application.request, application.options) };
};

describe('A · el aumento parte el mismo día que el ítem: su primer período también se actualiza en la línea del producto', () => {
	it('CTR-2026-193: +15 % desde enero sobre el ítem de la renovación (parte el 01-01) → las 12 Por Emitir de 2027 a 15 × 1,02', () => {
		const row = pact({ contract_item_id: REN, effective_date: '2027-01-01', next_effective_date: '2027-01-01' });
		const ctx = context({
			items: [vigente(), renovacion()],
			invoices: [...monthly(2026, LICENCIA, 11), ...monthly(2027, REN)],
			scheduled_changes: [row],
			today: '2026-12-11',
		});
		const { application, plan } = apply(ctx, row);

		expect(application.options.item_effective_dates).toEqual({ [REN]: '2027-01-01' });
		expect(plan.preview.blockers).toEqual([]);
		// Antes: enero quedaba fuera (11 líneas actualizadas) y su diferencia entraba como línea aparte en la factura de febrero.
		expect(lineValues(plan)).toEqual(MONTHS.map((mm) => [`inv-2027-${mm}`, 15, 1.02, 15.3]));
		expect(ops(plan, 'create_invoices')).toEqual([]);
		expect(inserted(plan).map((item) => pick(item, ['categoria', 'start_date', 'end_date', 'related_item_id']))).toEqual([
			{ categoria: 'UPSELL', start_date: '2027-01-01', end_date: '2027-12-31', related_item_id: REN },
		]);
	});

	it('CTR-2026-194 (cuenta nueva): un ítem que parte el 01-12 con el reajuste desde el 01-12 → la factura de diciembre sale al valor nuevo', () => {
		const row = pact();
		const nuevo = itemRow({ ...PF, start_date: '2026-12-01', end_date: '2027-11-30', booking_date: '2026-11-20' });
		const invoices = [
			...monthly(2026, LICENCIA).filter((invoice) => invoice.id === 'inv-2026-12'),
			...monthly(2027, LICENCIA).filter((invoice) => invoice.id !== 'inv-2027-12'),
		];
		const ctx = context({ items: [nuevo], invoices, scheduled_changes: [row], today: '2026-11-28' });
		const { plan } = apply(ctx, row);

		expect(plan.preview.blockers).toEqual([]);
		expect(lineValues(plan).map(([id, quantity, unit]) => [id, quantity, unit])).toEqual(invoices.map((invoice) => [invoice.id, 15, 1.02]));
		expect(ops(plan, 'create_invoices')).toEqual([]);
	});

	it('una rebaja pedida a mano sobre un producto ya renovado rige en la renovación desde su primer período (no desde el segundo)', () => {
		const ctx = context({
			items: [vigente(), renovacion()],
			invoices: [...monthly(2026, LICENCIA, 11), ...monthly(2027, REN)],
			today: '2026-11-28',
		});
		const plan = planChange(ctx, {
			effective_date: '2026-12-01',
			origin: { type: 'manual' },
			reason: 'Rebaja',
			change: { type: 'item_change', items: [{ item_id: LICENCIA, quantity: 15, unit_price: 0.8 }] },
		});

		expect(plan.preview.blockers).toEqual([]);
		expect(plan.preview.warnings.map((warning) => warning.code)).not.toContain('downsell_from_next_period');
		expect(inserted(plan).map((item) => pick(item, ['categoria', 'start_date', 'related_item_id']))).toEqual([
			{ categoria: 'DOWNSELL', start_date: '2026-12-01', related_item_id: LICENCIA },
			{ categoria: 'DOWNSELL', start_date: '2027-01-01', related_item_id: REN },
		]);
		// Cada tramo reescribe sus propias facturas: diciembre el ítem de 2026 y las de 2027 el de la renovación. Antes la pasada del ítem de
		// 2026 quitaba las líneas de 2027 (no eran suyas) y la de la renovación las reescribía desde febrero.
		expect(ops(plan, 'delete_line')).toEqual([]);
		expect(lineValues(plan)).toEqual([['inv-2026-12', 15, 0.8, 12], ...MONTHS.map((mm) => [`inv-2027-${mm}`, 15, 0.8, 12])]);
		expect(plan.event).toMatchObject({ type: 'DOWNSELL', amount_delta: -1.35 });
	});
});

describe('B · producto ya renovado y todavía vigente (CTR-2026-193: renovado para el 01-01-2027, +15 % desde el 01-12-2026)', () => {
	const build = (row: ScheduledChangeRow) =>
		context({
			items: [vigente(), renovacion()],
			invoices: [...monthly(2026, LICENCIA, 11), ...monthly(2027, REN)],
			scheduled_changes: [row],
			today: '2026-12-11',
		});

	it('diciembre del ítem vigente y todo el ítem de la renovación quedan en la línea del producto (15 × 1,02), sin líneas aparte', () => {
		// El cambio se guardó sobre el ítem de la renovación, como pedía la pantalla.
		const row = pact({ contract_item_id: REN });
		const { application, plan } = apply(build(row), row);

		expect(application.options.item_effective_dates).toEqual({ [LICENCIA]: '2026-12-01', [REN]: '2027-01-01' });
		expect(plan.preview.blockers).toEqual([]);
		expect(lineValues(plan)).toEqual([['inv-2026-12', 15, 1.02, 15.3], ...MONTHS.map((mm) => [`inv-2027-${mm}`, 15, 1.02, 15.3])]);
		expect(ops(plan, 'create_invoices')).toEqual([]);
		expect(plan.preview.invoices.updated.map((invoice) => [invoice.id, invoice.subtotal_before, invoice.subtotal_after])).toEqual([
			['inv-2026-12', 13.35, 15.3],
			...MONTHS.map((mm) => [`inv-2027-${mm}`, 13.35, 15.3]),
		]);
	});

	it('el MRR sube una vez (13,35 → 15,30 = +1,95): el ítem vigente y el de su renovación son el mismo producto', () => {
		const row = pact({ contract_item_id: REN });
		const { plan } = apply(build(row), row);

		expect(plan.event).toMatchObject({ type: 'UPSELL', subtype: 'price_step', amount_delta: 1.95 });
		expect(plan.preview.rsm.mrr_delta).toBe(1.95);
		expect(plan.preview.product_changes).toMatchObject([
			{
				item_id: LICENCIA,
				effective_date: '2026-12-01',
				before: { quantity: 15, unit_price: 0.89, mrr: 13.35 },
				after: { unit_price: 1.02, mrr: 15.3 },
			},
			{
				item_id: REN,
				effective_date: '2027-01-01',
				before: { quantity: 15, unit_price: 0.89, mrr: 13.35 },
				after: { unit_price: 1.02, mrr: 15.3 },
			},
		]);
	});

	it('igual con el cambio de alcance contrato o guardado sobre el ítem de 2026 (dato anterior): mismo resultado', () => {
		for (const scope of [null, LICENCIA]) {
			const row = pact({ contract_item_id: scope });
			const { plan } = apply(build(row), row);

			expect(lineValues(plan)).toHaveLength(13);
			expect(plan.event).toMatchObject({ amount_delta: 1.95 });
		}
	});

	it('el producto vigente con una ampliación previa: diciembre pasa a una sola línea con la cantidad y el precio del producto', () => {
		// S07273: 1 unidad + ampliación de 1 (cantidad) desde el 25-11, las dos renovadas en un ítem de 2 para 2027.
		const base = vigente({ quantity: 1, unit_price: 968, monthly_price: 968, billing_period_price: 968 });
		const ampliacion = itemRow({
			...PF,
			id: 'up-1',
			categoria: 'UPSELL',
			related_item_id: LICENCIA,
			adjustment_kind: 'quantity',
			quantity: 1,
			unit_price: 968,
			monthly_price: 968,
			billing_period_price: 968,
			start_date: '2026-11-25',
			renewed_by_item_id: REN,
		});
		const siguiente = renovacion({ quantity: 2, unit_price: 968, monthly_price: 1936, billing_period_price: 1936 });
		const december = monthly(2026, LICENCIA, 11, {
			quantity: 2,
			unit_price: 968,
			unit_price_invoice: 968,
			subtotal: 1936,
			subtotal_invoice: 1936,
		});
		const next = monthly(2027, REN, 0, { quantity: 2, unit_price: 968, unit_price_invoice: 968, subtotal: 1936, subtotal_invoice: 1936 });
		const row = pact({ contract_item_id: REN });
		const ctx = context({
			items: [base, ampliacion, siguiente],
			invoices: [...december, ...next],
			scheduled_changes: [row],
			today: '2026-12-01',
		});
		const { plan } = apply(ctx, row);

		expect(plan.preview.blockers).toEqual([]);
		expect(lineValues(plan)).toEqual([['inv-2026-12', 2, 1113.2, 2226.4], ...MONTHS.map((mm) => [`inv-2027-${mm}`, 2, 1113.2, 2226.4])]);
		expect(plan.event).toMatchObject({ amount_delta: 290.4 });
	});
});

describe('reajuste repetido: el mismo cambio no se aplica dos veces al mismo producto (duplicate_pact_same_group)', () => {
	const aplicado = (overrides: Partial<ScheduledChangeRow> = {}) => pact({ id: 'pact-0', status: 'applied', ...overrides });
	const ctxWith = (rows: ScheduledChangeRow[], items = [itemRow(), soporteRow()]) =>
		context({ items, invoices: ['10', '11', '12'].map((mm) => invoiceRow(mm)), scheduled_changes: rows });

	it('Aragón CTR-2026-108: el 15 % del contrato ya aplicado y el mismo 15 % guardado sobre el producto → no se aplica', () => {
		const row = pact({ contract_item_id: LICENCIA });
		const application = pactApplication(ctxWith([aplicado(), row]), row, {});

		expect(application.blockers.map((blocker) => blocker.code)).toEqual(['duplicate_pact_same_group']);
		expect(application.blockers[0].message).toContain('ya se aplicó');
		expect(application.blockers[0].message).toContain('Licencia');
	});

	it('S06664: dos cambios iguales sobre el mismo ítem (creados con dos minutos de diferencia) → el segundo no se aplica', () => {
		const row = pact({ contract_item_id: LICENCIA });
		const application = pactApplication(ctxWith([aplicado({ contract_item_id: LICENCIA }), row]), row, {});

		expect(application.blockers.map((blocker) => blocker.code)).toEqual(['duplicate_pact_same_group']);
	});

	it('el aplicado quedó en el ítem de 2026 y el nuevo en el de su renovación: es el mismo producto → no se aplica', () => {
		const row = pact({ contract_item_id: REN });
		const ctx = context({
			items: [vigente(), renovacion()],
			invoices: [...monthly(2026, LICENCIA, 11), ...monthly(2027, REN)],
			scheduled_changes: [aplicado({ contract_item_id: LICENCIA }), row],
			today: '2026-12-11',
		});

		expect(pactApplication(ctx, row, {}).blockers.map((blocker) => blocker.code)).toEqual(['duplicate_pact_same_group']);
	});

	it('cambio de alcance contrato con el mismo reajuste ya aplicado a un producto: va solo a los demás productos', () => {
		const row = pact();
		const application = pactApplication(ctxWith([aplicado({ contract_item_id: LICENCIA }), row]), row, {});

		expect(application.blockers).toEqual([]);
		expect((application.request.change.items as Array<{ item_id: string }>).map((item) => item.item_id)).toEqual([SOPORTE]);
	});

	it('no es repetido: otro producto, otra madre del mismo producto, otro valor, otra fecha, uno revertido o al renovar', () => {
		const otraMadre = itemRow({ id: 'lic-2', quantity: 2, monthly_price: 200, billing_period_price: 200 });
		const cases: Array<[ScheduledChangeRow, ScheduledChangeRow, ReturnType<typeof itemRow>[]?]> = [
			[aplicado({ contract_item_id: SOPORTE }), pact({ contract_item_id: LICENCIA })],
			// S02460 y otros: dos ítems madre del mismo producto, un cambio por cada uno (lote con filtro de productos).
			[aplicado({ contract_item_id: 'lic-2' }), pact({ contract_item_id: LICENCIA }), [itemRow(), otraMadre]],
			[aplicado({ contract_item_id: LICENCIA, value: 10 }), pact({ contract_item_id: LICENCIA })],
			[aplicado({ contract_item_id: LICENCIA, effective_date: '2026-11-01' }), pact({ contract_item_id: LICENCIA })],
			[aplicado({ contract_item_id: LICENCIA, status: 'cancelled' }), pact({ contract_item_id: LICENCIA })],
			[aplicado({ contract_item_id: LICENCIA, kind: 'quantity' }), pact({ contract_item_id: LICENCIA })],
		];

		for (const [previous, row, items] of cases)
			expect(pactApplication(ctxWith([previous, row], items), row, {}).blockers.map((blocker) => blocker.code)).toEqual([]);
		// Al renovar: el 5 % de la renovación del año pasado no bloquea el de esta.
		const renewal = pact({ trigger: 'on_renewal', effective_date: null, next_effective_date: null, value: 5 });
		const previous = aplicado({ trigger: 'on_renewal', effective_date: null, next_effective_date: null, value: 5 });

		expect(pactApplication(ctxWith([previous, renewal]), renewal, {}).blockers).toEqual([]);
	});
});

describe('ítems terminados sin renovar (S07273)', () => {
	it('cambio de alcance contrato: el ítem que terminó el 31-08 queda fuera y el resto recibe el cambio (antes fallaba el contrato entero)', () => {
		const row = pact();
		const terminado = itemRow({ id: 'old-1', quantity: 25, monthly_price: 2500, billing_period_price: 2500, end_date: '2026-08-31' });
		const ctx = context({
			items: [terminado, soporteRow()],
			invoices: ['10', '11', '12'].map((mm) => ({
				...invoiceRow(mm),
				lines: invoiceRow(mm).lines.filter((line) => line.contract_item_id === SOPORTE),
			})),
			scheduled_changes: [row],
			today: '2026-11-28',
		});
		const { application, plan } = apply(ctx, row);

		expect((application.request.change.items as Array<{ item_id: string }>).map((item) => item.item_id)).toEqual([SOPORTE]);
		expect(plan.preview.blockers).toEqual([]);
		expect(inserted(plan).map((item) => pick(item, ['product_name', 'start_date']))).toEqual([
			{ product_name: 'Soporte', start_date: '2026-12-01' },
		]);
	});

	it('cambio guardado sobre un ítem que ya terminó: bloqueo claro (item_ended), no un error del contrato', () => {
		const row = pact({ contract_item_id: 'old-1' });
		const terminado = itemRow({ id: 'old-1', end_date: '2026-08-31' });
		const ctx = context({ items: [terminado, soporteRow()], invoices: [], scheduled_changes: [row], today: '2026-11-28' });
		const application = pactApplication(ctx, row, {});

		expect(application.blockers.map((blocker) => blocker.code)).toEqual(['item_ended']);
		expect(application.blockers[0].message).toContain('terminó el 2026-08-31');
	});

	// Soporte 11-12 (S07273 en producción): "en la renovación" saltaba el control y renovaba hacia atrás los ítems terminados (desde el
	// 01-09, con la factura de puesta al día), en la ficha y en el lote.
	describe('"en la renovación"', () => {
		const alRenovar = (overrides: Partial<ScheduledChangeRow> = {}) =>
			pact({ trigger: 'on_renewal', effective_date: null, next_effective_date: null, ...overrides });
		const terminado = () => itemRow({ id: 'old-1', quantity: 25, monthly_price: 2500, billing_period_price: 2500, end_date: '2026-08-31' });
		const ctxOf = (row: ScheduledChangeRow, items: ReturnType<typeof itemRow>[]) =>
			context({ items, invoices: [], scheduled_changes: [row], today: '2026-12-11' });

		it('cambio de alcance contrato: la renovación lleva solo los ítems vigentes; el terminado queda fuera', () => {
			const row = alRenovar();
			const application = pactApplication(ctxOf(row, [terminado(), soporteRow()]), row, {});

			expect(application.blockers).toEqual([]);
			expect(application.request.change.type).toBe('renewal');
			expect((application.request.change.items as Array<{ item_id: string }>).map((item) => item.item_id)).toEqual([SOPORTE]);
		});

		it('cambio de un solo producto ya terminado: se bloquea y manda a Renovar (no lo renueva hacia atrás)', () => {
			const row = alRenovar({ contract_item_id: 'old-1' });
			const application = pactApplication(ctxOf(row, [terminado(), soporteRow()]), row, {});

			expect(application.blockers.map((blocker) => blocker.code)).toEqual(['item_ended']);
			expect(application.blockers[0].message).toContain('terminó el 2026-08-31 y no se renovó: aplicar este cambio lo renovaría hacia atrás');
			expect(application.blockers[0].next_step).toContain('desde Renovar');
		});

		it('cambio de alcance contrato con todos los ítems terminados: se bloquea', () => {
			const row = alRenovar();
			const application = pactApplication(ctxOf(row, [terminado()]), row, {});

			expect(application.blockers.map((blocker) => blocker.code)).toEqual(['item_ended']);
		});

		it('sin ítems terminados no cambia nada: la renovación lleva todos los vigentes', () => {
			const row = alRenovar();
			const application = pactApplication(ctxOf(row, [itemRow(), soporteRow()]), row, {});

			expect(application.blockers).toEqual([]);
			expect((application.request.change.items as Array<{ item_id: string }>).map((item) => item.item_id)).toEqual([LICENCIA, SOPORTE]);
		});
	});
});
