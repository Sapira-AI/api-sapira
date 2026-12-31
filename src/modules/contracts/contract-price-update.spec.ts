/**
 * "Actualizar el precio" (F23, Domi 30-12): el mismo modelo de precio con valores nuevos (`price_model_change` con `price_update: true`).
 * Hasta ahora un producto por consumo no tenía una ruta propia para cambiar su precio y soporte lo corregía por base de datos (23 contratos
 * de SimpliRoute el 29 y 30-12). Casos reales, como estaban antes de esa corrección:
 *
 * - **CTR-2026-114** (UF, se factura en pesos): PATHFINDER+ 66 × 0,77 por unidad (Vehículos), mensual vencido del 01-07 al 31-12-2026, **ya
 *   renovado** para 2027 a 0,88 (unitario base 0,77). Octubre y noviembre emitidos; diciembre por emitir. El precio nuevo 0,88 debía regir
 *   desde diciembre y todo cambio de precio se bloqueaba por "ya fue renovado".
 * - **CTR-2026-308** (ARS): PATHFINDER+ 10 × 54.985 por unidad con mínimo 549.850, mensual vencido, renovado el 01-12-2026 (RENEWAL sin
 *   unitario base: se renovó al mismo precio). El precio nuevo 63.232,75 (mínimo 632.327,50) rige desde diciembre, su primer período:
 *   Expansión de 82.477,50 en diciembre.
 */
import { BadRequestException } from '@nestjs/common';

import { type ChangeContext, type ChangeInvoiceRow, type ChangePlan, planChange } from './contract-changes';
import { context, contractRow, invoiceRow, itemRow, request } from './contract-changes.test-fixtures';

const METRIC = '6ef856e4-675a-4c2b-8558-ce226b6d7624';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ops = (plan: ChangePlan, kind: string): any[] => plan.ops.filter((op) => op.kind === kind);
const codes = (plan: ChangePlan) => plan.preview.warnings.map((warning) => warning.code);
const blockers = (plan: ChangePlan) => plan.preview.blockers.map((blocker) => blocker.code);
/** Errores de validación del plan (400 con `errors[{ field, message, code }]`). */
const errorsOf = (run: () => unknown): Array<{ field: string; message: string; code?: string }> => {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(BadRequestException);

		return ((error as BadRequestException).getResponse() as { errors: Array<{ field: string; message: string; code?: string }> }).errors;
	}

	throw new Error('El plan no rechazó el pedido');
};
const lastDay = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
const nextMonth = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 1)).toISOString().slice(0, 10);
const perUnit = (unit: number, extra: Record<string, unknown> = {}) => ({
	model: 'standard',
	quantity_type: 'metered',
	unit_amount: unit,
	billable_metric_id: METRIC,
	...extra,
});
const rawPrice = (id: string, unit: number, extra: Record<string, unknown> = {}) => ({
	price_id: id,
	price_version: 1,
	price_model: 'standard',
	price_quantity_type: 'metered',
	price_billable_metric_id: METRIC,
	price_unit_amount: unit,
	...extra,
});

/** Factura del período `ym` con una línea del producto (`line`): por emitir salvo que `invoice` diga otra cosa. */
const invoiceOf = (
	ym: string,
	itemId: string,
	line: Partial<ChangeInvoiceRow['lines'][number]>,
	invoice: Partial<ChangeInvoiceRow> = {}
): ChangeInvoiceRow => {
	const base = invoiceRow('10');
	const subtotal = line.subtotal ?? 0;

	return {
		...base,
		id: `inv-${ym}`,
		invoice_number: null,
		status: 'Por Emitir',
		issue_date: nextMonth(ym),
		due_date: nextMonth(ym),
		tax_rate: 0,
		subtotal,
		vat: 0,
		amount_invoice: subtotal,
		total_invoice: subtotal,
		...invoice,
		lines: [
			{
				...base.lines[0],
				id: `line-${ym}`,
				invoice_id: `inv-${ym}`,
				contract_item_id: itemId,
				description: `PATHFINDER+ ${ym}`,
				tax_amount: 0,
				tax_amount_invoice: 0,
				total: subtotal,
				total_invoice: subtotal,
				subtotal_invoice: subtotal,
				billing_period_start: `${ym}-01`,
				billing_period_end: `${ym}-${String(lastDay(ym)).padStart(2, '0')}`,
				unit_of_measure: 'Vehículo',
				...line,
			},
		],
	};
};
/** Las facturas del fixture van en la moneda del contrato (como en producción: una línea rehecha vuelve a una factura de su moneda). */
const inCurrency = (currency: string, invoices: ChangeInvoiceRow[]): ChangeInvoiceRow[] =>
	invoices.map((invoice) => ({ ...invoice, contract_currency: currency, invoice_currency: currency }));
const update = (itemId: string, price: Record<string, unknown>, effective: string, item: Record<string, unknown> = {}) =>
	request({ type: 'price_model_change', items: [{ item_id: itemId, price, price_update: true, ...item }] } as never, {
		effective_date: effective,
		reason: 'Precio nuevo',
	});
/** Destino de cada período rehecho (`create_invoices.merge_into`). */
const destinations = (plan: ChangePlan) =>
	Object.fromEntries(
		ops(plan, 'create_invoices').flatMap((op) =>
			op.invoices.map((invoice: { billing_period_start: string }, index: number) => [
				invoice.billing_period_start.slice(0, 7),
				op.merge_into[index],
			])
		)
	);
const generatedLines = (plan: ChangePlan) =>
	ops(plan, 'create_invoices').flatMap((op) => op.invoices.flatMap((invoice: { lines: Array<Record<string, unknown>> }) => invoice.lines));

describe('Actualizar el precio de un producto ya renovado (SimpliRoute CTR-2026-114)', () => {
	const OLD = '959dbdf8-6b4d-4692-84fd-1822c42e4cf0';
	const NEXT = '39a33103-d600-4373-b6d4-f30386bc0e4f';
	const months2027 = ['2027-01', '2027-02', '2027-03'];
	const ctr114 = (overrides: Partial<ChangeContext> = {}): ChangeContext =>
		context({
			contract: contractRow({
				contract_number: 'CTR-2026-114',
				contract_currency: 'CLF',
				invoice_currency: 'CLF',
				billing_anchor_day: null,
				contract_end_date: '2027-12-31',
				company: { ...contractRow().company, tax_rate: '0' },
			}),
			items: [
				itemRow({
					id: OLD,
					product_name: 'PATHFINDER+',
					categoria: 'RENEWAL',
					item_type: 'Variable',
					unit_of_measure: 'Vehículo',
					quantity: 66,
					unit_price: 0.77,
					annual_unit_price: 9.24,
					monthly_price: 50.82,
					billing_period_price: 50.82,
					price: 304.92,
					final_price: 304.92,
					term_months: 6,
					billing_method: 'Vencido',
					start_date: '2026-07-01',
					end_date: '2026-12-31',
					booking_date: '2026-07-01',
					currency: 'CLF',
					auto_renew: true,
					renewed_by_item_id: NEXT,
					price_id: 'price-077',
					raw: rawPrice('price-077', 0.77),
				}),
				itemRow({
					id: NEXT,
					product_name: 'PATHFINDER+',
					categoria: 'RENEWAL',
					item_type: 'Variable',
					unit_of_measure: 'Vehículo',
					quantity: 66,
					unit_price: 0.88,
					annual_unit_price: 10.56,
					monthly_price: 58.08,
					billing_period_price: 58.08,
					price: 696.96,
					final_price: 696.96,
					term_months: 12,
					billing_method: 'Vencido',
					start_date: '2027-01-01',
					end_date: '2027-12-31',
					booking_date: '2026-12-01',
					currency: 'CLF',
					auto_renew: true,
					renews_item_id: OLD,
					price_id: 'price-088',
					raw: { ...rawPrice('price-088', 0.88), renewal_base_unit_price: 0.77 },
				}),
			],
			invoices: inCurrency('CLF', [
				invoiceOf(
					'2026-10',
					OLD,
					{ quantity: 61.64, unit_price: 0.769955, subtotal: 47.46, quantity_source: 'consumption' },
					{ status: 'Emitida', invoice_number: 'F-1' }
				),
				invoiceOf(
					'2026-11',
					OLD,
					{ quantity: 71.41, unit_price: 0.77006, subtotal: 54.99, quantity_source: 'consumption' },
					{ status: 'Emitida', invoice_number: 'F-2' }
				),
				// Diciembre por emitir con su consumo ya cargado (69 vehículos) al precio anterior.
				invoiceOf('2026-12', OLD, { quantity: 69, unit_price: 0.77, subtotal: 53.13, quantity_source: 'consumption' }),
				...months2027.map((ym) => invoiceOf(ym, NEXT, { quantity: 66, unit_price: 0.88, subtotal: 58.08, quantity_source: 'pending' })),
			]),
			billable_metrics: new Map([[METRIC, 'active']]),
			today: '2026-12-29',
			...overrides,
		});

	it('ya no se bloquea: el precio nuevo rige en diciembre, en la misma factura, y la renovación de 2027 queda igual', () => {
		const plan = planChange(ctr114(), update(OLD, perUnit(0.88), '2026-12-01'));

		expect(blockers(plan)).toEqual([]);
		// El tramo nuevo: diciembre, 66 × 0,88, continúa el producto original (unitario base 0,77 para separar el alza en el devengo).
		const inserted = ops(plan, 'insert_item')[0].item;

		expect(inserted).toMatchObject({
			categoria: 'RENEWAL',
			start_date: '2026-12-01',
			end_date: '2026-12-31',
			quantity: 66,
			unit_price: 0.88,
			renews_item_id: OLD,
			renewal_base_unit_price: 0.77,
			supersedes_price_id: 'price-077',
		});
		// El original termina el 30-11 y lo continúa el tramo nuevo.
		expect(ops(plan, 'update_item').find((op) => op.item_id === OLD).set).toMatchObject({ end_date: '2026-11-30', renewed_by_key: inserted.key });
		// La renovación de 2027 pasa a renovar el tramo nuevo; como vale lo mismo que él (58,08), ya no trae alza propia en enero.
		expect(ops(plan, 'set_renewal_base')).toEqual([
			{ kind: 'set_renewal_base', item_id: NEXT, renews_key: inserted.key, renewal_base_unit_price: null },
		]);
		expect(codes(plan)).toContain('renewal_kept');
		// Diciembre se rehace en su misma factura con el consumo cargado: 69 × 0,88 = 60,72. Lo de 2027 no se toca.
		expect(destinations(plan)).toEqual({ '2026-12': 'inv-2026-12' });
		expect(generatedLines(plan)).toHaveLength(1);
		expect(generatedLines(plan)[0]).toMatchObject({ quantity: 69, unit_price: 0.88, subtotal: 60.72, quantity_source: 'consumption' });
		expect(ops(plan, 'delete_line').map((op) => op.line_id)).toEqual(['line-2026-12']);
		expect(plan.preview.invoices.created).toEqual([]);
		expect(plan.preview.invoices.cancelled).toEqual([]);
		// Expansión de diciembre: 58,08 − 50,82 = 7,26 UF al mes.
		expect(plan.event).toMatchObject({ type: 'UPSELL', subtype: 'price_update', title: 'Actualización de precio', amount_delta: 7.26 });
	});

	it('con un precio intermedio (0,80) el alza no se cuenta dos veces: 1,98 en diciembre y 5,28 al partir la renovación', () => {
		const plan = planChange(ctr114(), update(OLD, perUnit(0.8), '2026-12-01'));
		const inserted = ops(plan, 'insert_item')[0].item;

		expect(blockers(plan)).toEqual([]);
		expect(inserted).toMatchObject({ unit_price: 0.8, renewal_base_unit_price: 0.77 });
		expect(plan.event).toMatchObject({ type: 'UPSELL', amount_delta: 1.98 });
		// La renovación mide su delta contra el tramo nuevo (0,80 × 66 = 52,80): 58,08 − 52,80 = 5,28, no 7,26.
		expect(ops(plan, 'set_renewal_base')[0]).toMatchObject({ item_id: NEXT, renews_key: inserted.key, renewal_base_unit_price: 0.8 });
	});

	it('los demás cambios siguen bloqueados en un producto ya renovado (cambiar el modelo, sin `price_update`)', () => {
		const plan = planChange(
			ctr114(),
			request({ type: 'price_model_change', items: [{ item_id: OLD, price: perUnit(0.88) }] } as never, { effective_date: '2026-12-01' })
		);

		expect(blockers(plan)).toContain('item_already_renewed');
	});

	it('conserva el modelo: otro modelo, otro tipo de cantidad u otro modo de cobro se rechazan; los mismos valores también', () => {
		const tiers = {
			model: 'graduated',
			quantity_type: 'metered',
			billable_metric_id: METRIC,
			tiers: [{ from: 1, to: null, per_unit_amount: 0.88 }],
		};

		expect(errorsOf(() => planChange(ctr114(), update(OLD, tiers, '2026-12-01'))).map((error) => error.code)).toContain(
			'price_update_changes_model'
		);
		expect(
			errorsOf(() => planChange(ctr114(), update(OLD, { model: 'standard', quantity_type: 'fixed', unit_amount: 0.88 }, '2026-12-01'))).map(
				(error) => error.code
			)
		).toContain('price_update_changes_model');
		expect(
			errorsOf(() => planChange(ctr114(), update(OLD, perUnit(0.88), '2026-12-01', { billing_method: 'Anticipado' }))).map(
				(error) => error.field
			)
		).toContain('change.items.0.billing_method');
		expect(errorsOf(() => planChange(ctr114(), update(OLD, perUnit(0.77), '2026-12-01'))).map((error) => error.code)).toContain(
			'price_model_unchanged'
		);
	});

	it('la línea editada a mano conserva su cantidad y toma el precio nuevo; sigue marcada como editada a mano', () => {
		const manual = ctr114();

		manual.invoices = inCurrency(
			'CLF',
			manual.invoices.map((invoice) =>
				invoice.id === 'inv-2026-12'
					? invoiceOf('2026-12', OLD, { quantity: 70, unit_price: 0.75, subtotal: 52.5, quantity_source: 'manual' })
					: invoice
			)
		);
		const plan = planChange(manual, update(OLD, perUnit(0.88), '2026-12-01'));

		expect(blockers(plan)).toEqual([]);
		expect(codes(plan)).toContain('manual_quantity_kept');
		expect(codes(plan)).not.toContain('manual_edit_replaced');
		// 70 × 0,88 = 61,60 (antes 70 × 0,75 escrito a mano).
		expect(generatedLines(plan)[0]).toMatchObject({ quantity: 70, unit_price: 0.88, subtotal: 61.6, quantity_source: 'manual' });
		expect(destinations(plan)).toEqual({ '2026-12': 'inv-2026-12' });
		// La cantidad a mano no es un consumo registrado: no se mueve nada en los consumos.
		expect(ops(plan, 'move_consumption')).toEqual([]);
	});

	it('un consumo cargado con su propio unitario del período se conserva, con aviso', () => {
		const own = ctr114();

		own.invoices = own.invoices.map((invoice) =>
			invoice.id === 'inv-2026-12'
				? invoiceOf('2026-12', OLD, {
						quantity: 69,
						unit_price: 0.7,
						subtotal: 48.3,
						quantity_source: 'consumption',
						consumption: { quantity: 69, unit_price: 0.7, amount_override: null, apply_item_discount: true, is_estimated: false },
					} as never)
				: invoice
		);
		const plan = planChange(own, update(OLD, perUnit(0.88), '2026-12-01'));

		expect(codes(plan)).toContain('consumption_own_price_kept');
		expect(generatedLines(plan)[0]).toMatchObject({ quantity: 69, unit_price: 0.7, subtotal: 48.3 });
	});
});

describe('Actualizar el precio desde el primer período del producto (SimpliRoute CTR-2026-308)', () => {
	const ITEM = '77946718-c9a3-49c7-a9a3-52b0c1e854ee';
	const months = [
		'2026-12',
		'2027-01',
		'2027-02',
		'2027-03',
		'2027-04',
		'2027-05',
		'2027-06',
		'2027-07',
		'2027-08',
		'2027-09',
		'2027-10',
		'2027-11',
	];
	const ctr308 = (item: Parameters<typeof itemRow>[0] = {}): ChangeContext =>
		context({
			contract: contractRow({
				contract_number: 'CTR-2026-308',
				contract_currency: 'ARS',
				invoice_currency: 'ARS',
				system_currency: 'USD',
				company_currency: 'ARS',
				billing_anchor_day: null,
				contract_end_date: '2027-11-30',
				company: { ...contractRow().company, country: 'Argentina', tax_rate: '0', currency: 'ARS' },
			}),
			items: [
				itemRow({
					id: ITEM,
					product_name: 'PATHFINDER+',
					categoria: 'RENEWAL',
					item_type: 'Variable',
					unit_of_measure: 'Vehículo',
					quantity: 10,
					unit_price: 54985,
					annual_unit_price: 659820,
					monthly_price: 549850,
					billing_period_price: 549850,
					price: 6598200,
					final_price: 6598200,
					term_months: 12,
					billing_method: 'Vencido',
					start_date: '2026-12-01',
					end_date: '2027-11-30',
					booking_date: '2026-12-01',
					currency: 'ARS',
					auto_renew: true,
					price_id: 'price-old',
					raw: rawPrice('price-old', 54985, { price_minimum_amount: 549850 }),
					...item,
				}),
			],
			invoices: inCurrency(
				'ARS',
				months.map((ym) => invoiceOf(ym, ITEM, { quantity: 10, unit_price: 54985, subtotal: 549850, quantity_source: 'pending' }))
			),
			billable_metrics: new Map([[METRIC, 'active']]),
			today: '2026-12-29',
		});
	const newPrice = perUnit(63232.75, { minimum_amount: 632327.5 });

	it('el producto se reescribe en su lugar: sus 12 facturas quedan con el precio nuevo y diciembre registra la Expansión de 82.477,50', () => {
		const plan = planChange(ctr308(), update(ITEM, newPrice, '2026-12-01'));

		expect(blockers(plan)).toEqual([]);
		// Sin tramo nuevo: el mismo producto, con su precio (versión siguiente) y su mensual nuevos.
		expect(ops(plan, 'insert_item')).toEqual([]);
		expect(ops(plan, 'update_item')[0]).toMatchObject({
			item_id: ITEM,
			set: { unit_price: 63232.75, monthly_price: 632327.5, final_price: 7587930 },
		});
		expect(ops(plan, 'set_item_price')[0]).toMatchObject({ item_id: ITEM, version: 2, supersedes_price_id: 'price-old' });
		// Se renovó al mismo precio (sin unitario base): el base pasa a ser el anterior para que el devengo separe el alza en diciembre.
		expect(ops(plan, 'set_renewal_base')).toEqual([{ kind: 'set_renewal_base', item_id: ITEM, renewal_base_unit_price: 54985 }]);
		// Cada período vuelve a su factura, con 10 × 63.232,75 = 632.327,50.
		expect(destinations(plan)).toEqual(Object.fromEntries(months.map((ym) => [ym, `inv-${ym}`])));
		expect(generatedLines(plan).map((line) => line.subtotal)).toEqual(months.map(() => 632327.5));
		expect(plan.preview.invoices.created).toEqual([]);
		expect(plan.preview.invoices.cancelled).toEqual([]);
		expect(plan.event).toMatchObject({ type: 'UPSELL', subtype: 'price_update', title: 'Actualización de precio', amount_delta: 82477.5 });
	});

	it('un producto nuevo (no una renovación) entra con el valor actualizado: sin Expansión', () => {
		const plan = planChange(ctr308({ categoria: 'NEW' }), update(ITEM, newPrice, '2026-12-01'));

		expect(blockers(plan)).toEqual([]);
		expect(ops(plan, 'set_renewal_base')).toEqual([]);
		expect(plan.event).toMatchObject({ type: 'ITEM_CORRECTED', subtype: 'price_update', title: 'Actualización de precio' });
	});

	it('una renovación que ya traía su unitario base lo conserva: el alza se mide contra lo que renovó', () => {
		const plan = planChange(
			ctr308({ raw: { ...rawPrice('price-old', 54985, { price_minimum_amount: 549850 }), renewal_base_unit_price: 50000 } }),
			update(ITEM, newPrice, '2026-12-01')
		);

		expect(ops(plan, 'set_renewal_base')).toEqual([]);
	});

	it('si ya tiene su renovación creada, la renovación mide su delta contra el valor nuevo (no cuenta el alza otra vez)', () => {
		const NEXT = '88888888-c9a3-49c7-a9a3-52b0c1e854ee';
		const base = ctr308({ renewed_by_item_id: NEXT });
		const current = base.items[0];
		// Renovación de 2028 ya creada con el precio nuevo (63.232,75) y unitario base 54.985.
		const successor = itemRow({
			...current,
			id: NEXT,
			unit_price: 63232.75,
			monthly_price: 632327.5,
			billing_period_price: 632327.5,
			price: 7587930,
			final_price: 7587930,
			start_date: '2027-12-01',
			end_date: '2028-11-30',
			renews_item_id: ITEM,
			renewed_by_item_id: null,
			price_id: 'price-next',
			raw: { ...rawPrice('price-next', 63232.75, { price_minimum_amount: 632327.5 }), renewal_base_unit_price: 54985 },
		});
		const plan = planChange({ ...base, items: [current, successor] }, update(ITEM, newPrice, '2026-12-01'));

		expect(blockers(plan)).toEqual([]);
		expect(ops(plan, 'set_renewal_base')).toEqual([
			{ kind: 'set_renewal_base', item_id: ITEM, renewal_base_unit_price: 54985 },
			{ kind: 'set_renewal_base', item_id: NEXT, renewal_base_unit_price: null },
		]);
		expect(codes(plan)).toContain('renewal_kept');
		// Las facturas de la renovación no se tocan.
		expect(Object.keys(destinations(plan))).toEqual(months);
	});

	it('con facturas emitidas del producto no rige desde su inicio: pide elegir el período siguiente', () => {
		const issued = ctr308();

		issued.invoices = issued.invoices.map((invoice, index) => (index === 0 ? { ...invoice, status: 'Emitida', invoice_number: 'F-9' } : invoice));
		const plan = planChange(issued, update(ITEM, newPrice, '2026-12-01'));

		expect(blockers(plan)).toContain('issued_invoices_for_item');
		expect(plan.preview.blockers.find((blocker) => blocker.code === 'issued_invoices_for_item')?.message).toContain(
			'el precio solo se actualiza desde el inicio'
		);
	});

	it('desde un período posterior (febrero): diciembre y enero quedan con el precio anterior y nace el tramo con el nuevo', () => {
		const plan = planChange(ctr308(), update(ITEM, newPrice, '2027-02-01'));
		const inserted = ops(plan, 'insert_item')[0].item;

		expect(blockers(plan)).toEqual([]);
		expect(inserted).toMatchObject({ start_date: '2027-02-01', end_date: '2027-11-30', unit_price: 63232.75, renewal_base_unit_price: 54985 });
		expect(ops(plan, 'update_item').find((op) => op.item_id === ITEM).set).toMatchObject({ end_date: '2027-01-31' });
		expect(Object.keys(destinations(plan))).toEqual(months.slice(2));
		expect(ops(plan, 'set_renewal_base')).toEqual([]);
		expect(plan.event).toMatchObject({ type: 'UPSELL', subtype: 'price_update', amount_delta: 82477.5 });
	});
});

describe('Actualizar el precio de un producto por tramos', () => {
	const ITEM = 'aaaaaaaa-0000-4000-8000-000000000001';
	const tiersOf = (first: number, second: number) => [
		{ from: 1, to: 50, per_unit_amount: first, flat_amount: 0 },
		{ from: 51, to: null, per_unit_amount: second, flat_amount: 0 },
	];
	const months = ['2026-10', '2026-11', '2026-12'];
	const tiered = (): ChangeContext =>
		context({
			contract: contractRow({ contract_currency: 'USD', invoice_currency: 'USD', billing_anchor_day: null, contract_end_date: '2026-12-31' }),
			items: [
				itemRow({
					id: ITEM,
					product_name: 'Rutas',
					quantity: 60,
					// 50 × 10 + 10 × 8 = 580 al mes.
					unit_price: 9.666667,
					monthly_price: 580,
					billing_period_price: 580,
					price: 6960,
					final_price: 6960,
					billing_method: 'Vencido',
					currency: 'USD',
					price_id: 'price-t1',
					raw: {
						price_id: 'price-t1',
						price_version: 1,
						price_model: 'graduated',
						price_quantity_type: 'metered',
						price_billable_metric_id: METRIC,
						price_tiers: tiersOf(10, 8),
						price_minimum_amount: 500,
					},
				}),
			],
			invoices: inCurrency(
				'USD',
				months.map((ym) => invoiceOf(ym, ITEM, { quantity: 60, unit_price: 9.666667, subtotal: 580, quantity_source: 'pending' }))
			),
			billable_metrics: new Map([[METRIC, 'active']]),
			today: '2026-10-20',
		});

	it('los valores de los tramos y el mínimo cambian desde el período elegido; el MRR sigue a la cantidad base tarifada por tramos', () => {
		const price = { model: 'graduated', quantity_type: 'metered', billable_metric_id: METRIC, tiers: tiersOf(11, 9), minimum_amount: 550 };
		const plan = planChange(tiered(), update(ITEM, price, '2026-11-01'));
		const inserted = ops(plan, 'insert_item')[0].item;

		expect(blockers(plan)).toEqual([]);
		// 50 × 11 + 10 × 9 = 640 al mes: +60.
		expect(inserted).toMatchObject({ start_date: '2026-11-01', end_date: '2026-12-31', quantity: 60 });
		expect(inserted.price_spec).toMatchObject({ model: 'graduated', minimum_amount: 550 });
		expect(generatedLines(plan).map((line) => line.subtotal)).toEqual([640, 640]);
		expect(destinations(plan)).toEqual({ '2026-11': 'inv-2026-11', '2026-12': 'inv-2026-12' });
		expect(plan.event).toMatchObject({ type: 'UPSELL', subtype: 'price_update', amount_delta: 60 });
	});
});

describe('Actualizar el precio de un producto por consumo con cobro Anticipado (SimpliRoute CTR-2026-106)', () => {
	// Soporte 31-12 (F30): 33 productos por consumo vigentes en 27 contratos se cargaron Anticipado antes de que existiera la regla
	// "por consumo se factura Vencido", y "Actualizar el precio" los rechazaba aunque el modo de cobro no cambia. Domi (31-12): el modo
	// de cobro de un producto por consumo es libre. CTR-2026-106: 1 × 1,10 por unidad, Anticipado, renovado para 2027; octubre emitido,
	// noviembre y diciembre por emitir (diciembre con su fecha movida al 28-12 y el consumo del mes ya registrado: 7,77).
	const ITEM = '4b1f0f3e-5d0a-4a57-9a55-0f2f4f1c1061';
	const NEXT = '4b1f0f3e-5d0a-4a57-9a55-0f2f4f1c1062';
	const product = (overrides: Record<string, unknown>) =>
		itemRow({
			product_name: 'PATHFINDER+',
			item_type: 'Variable',
			unit_of_measure: 'Vehículo',
			quantity: 1,
			unit_price: 1.1,
			annual_unit_price: 13.2,
			monthly_price: 1.1,
			billing_period_price: 1.1,
			price: 13.2,
			final_price: 13.2,
			term_months: 12,
			billing_method: 'Anticipado',
			currency: 'CLF',
			auto_renew: true,
			...overrides,
		} as never);
	const ctr106 = (overrides: Partial<ChangeContext> = {}): ChangeContext =>
		context({
			contract: contractRow({
				contract_number: 'CTR-2026-106',
				contract_currency: 'CLF',
				invoice_currency: 'CLF',
				billing_anchor_day: null,
				contract_end_date: '2027-12-31',
				company: { ...contractRow().company, tax_rate: '0' },
			}),
			items: [
				product({
					id: ITEM,
					categoria: 'NEW',
					start_date: '2026-01-01',
					end_date: '2026-12-31',
					booking_date: '2026-01-01',
					renewed_by_item_id: NEXT,
					price_id: 'price-110',
					raw: rawPrice('price-110', 1.1),
				}),
				product({
					id: NEXT,
					categoria: 'RENEWAL',
					start_date: '2027-01-01',
					end_date: '2027-12-31',
					booking_date: '2026-12-01',
					renews_item_id: ITEM,
					price_id: 'price-110b',
					raw: rawPrice('price-110b', 1.1),
				}),
			],
			invoices: inCurrency('CLF', [
				invoiceOf('2026-10', ITEM, { quantity: 10, unit_price: 1.1, subtotal: 11, quantity_source: 'consumption' } as never, {
					status: 'Emitida',
					invoice_number: 'F-1061',
					issue_date: '2026-10-29',
				}),
				invoiceOf('2026-11', ITEM, { quantity: 10, unit_price: 1.1, subtotal: 11, quantity_source: 'consumption' } as never, {
					issue_date: '2026-11-27',
				}),
				invoiceOf('2026-12', ITEM, { quantity: 7.77, unit_price: 1.1, subtotal: 8.55, quantity_source: 'consumption' } as never, {
					issue_date: '2026-12-28',
				}),
				invoiceOf('2027-01', NEXT, { quantity: 1, unit_price: 1.1, subtotal: 1.1 }, { issue_date: '2027-01-01' }),
			]),
			consumption: [
				{
					contract_item_id: ITEM,
					period_start: '2026-11-01',
					quantity: 10,
					amount_override: null,
					unit_price: null,
					apply_item_discount: true,
				},
				{
					contract_item_id: ITEM,
					period_start: '2026-12-01',
					quantity: 7.77,
					amount_override: null,
					unit_price: null,
					apply_item_discount: true,
				},
			],
			billable_metrics: new Map([[METRIC, 'active']]),
			...overrides,
		} as never);

	it('ya no se rechaza: el precio nuevo rige en diciembre, sigue Anticipado y la línea se rehace en la misma factura con su consumo', () => {
		const plan = planChange(ctr106(), update(ITEM, perUnit(1.2), '2026-12-01'));

		expect(blockers(plan)).toEqual([]);
		expect(ops(plan, 'insert_item').map((op) => [op.item.start_date, op.item.end_date, op.item.billing_method])).toEqual([
			['2026-12-01', '2026-12-31', 'Anticipado'],
		]);
		// La factura de diciembre conserva su fecha (28-12): la línea nueva entra en esa misma factura.
		expect(destinations(plan)).toEqual({ '2026-12': 'inv-2026-12' });
		expect(generatedLines(plan).map((line) => [line.quantity, line.unit_price, line.subtotal, line.quantity_source])).toEqual([
			[7.77, 1.2, 9.32, 'consumption'],
		]);
		expect(codes(plan)).toContain('renewal_kept');
		expect(plan.event).toMatchObject({ subtype: 'price_update', title: 'Actualización de precio' });
		expect(plan.event.metadata).toMatchObject({ price_model: { billing_method_before: 'Anticipado', billing_method_after: 'Anticipado' } });
	});

	it('desde el inicio de la renovación (enero de 2027) se reescribe en su lugar y sigue Anticipado', () => {
		const plan = planChange(ctr106(), update(NEXT, perUnit(1.2), '2027-01-01'));

		expect(blockers(plan)).toEqual([]);
		expect(ops(plan, 'insert_item')).toEqual([]);
		expect(ops(plan, 'update_item').map((op) => op.item_id)).toContain(NEXT);
		// Enero se rehace en su misma factura; el resto de 2027 (sin factura en el caso) se genera al inicio de cada período.
		expect(destinations(plan)['2027-01']).toBe('inv-2027-01');
		expect(
			ops(plan, 'create_invoices')
				.flatMap((op) => op.invoices)
				.every((invoice: { issue_date: string; billing_period_start: string }) => invoice.issue_date === invoice.billing_period_start)
		).toBe(true);
	});

	it('cambiar el modo de cobro sigue sin ser parte de actualizar el precio', () => {
		expect(errorsOf(() => planChange(ctr106(), update(ITEM, perUnit(1.2), '2026-12-01', { billing_method: 'Vencido' })))).toEqual([
			{ field: 'change.items.0.billing_method', message: 'Actualizar el precio no cambia el modo de cobro: usa "Cambió cuándo se factura"' },
		]);
	});
});
