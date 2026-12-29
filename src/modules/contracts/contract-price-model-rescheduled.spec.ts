/**
 * Modelo de precio y facturas por emitir reprogramadas (F22, soporte 21-12). Caso real: SimpliRoute CTR-2026-433-ECUADOR (Ransa Ecuador),
 * un único ítem PATHFINDER+ 103 × 19,9139 USD, mensual vencido del 01-10-2026 al 30-09-2027, cargado como Fijo cuando era Por unidad
 * (Vehículos). Sus 12 facturas están Por Emitir; la de octubre se reprogramó al 09-12-2026 y la de noviembre al 17-12-2026 (101 unidades
 * editadas a mano). Las líneas rehechas se emparejaban con la Por Emitir del mes de emisión esperado: la corrección creaba una factura
 * del 01-11-2026 para octubre, ponía noviembre en la del 09-12 y anulaba la del 17-12; el cambio de modelo dejaba la del 17-12 con su
 * línea a mano y creaba otra factura de noviembre. Cada línea rehecha vuelve a la factura que ya cobraba ese período.
 */
import { type ChangeContext, type ChangeInvoiceRow, type ChangePlan, planChange } from './contract-changes';
import { context, contractRow, invoiceRow, itemRow, request } from './contract-changes.test-fixtures';

const ITEM = '325ba71a-2418-40ad-9929-174f36e21edb';
const METRIC = '6ef856e4-675a-4c2b-8558-ce226b6d7624';
const UNIT = 19.9139;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ops = (plan: ChangePlan, kind: string): any[] => plan.ops.filter((op) => op.kind === kind);
const codes = (plan: ChangePlan) => plan.preview.warnings.map((warning) => warning.code);
const metered = { model: 'standard', quantity_type: 'metered', unit_amount: UNIT, billable_metric_id: METRIC };
const months = ['2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08', '2027-09'];
const lastDay = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
const nextMonth = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 1)).toISOString().slice(0, 10);

/** Por Emitir del período `ym` con la línea fija 103 × 19,9139 = 2.051,13; `issue` = su fecha de emisión (vencido: el 1 del mes siguiente). */
const pendingInvoice = (ym: string, issue = nextMonth(ym), line: Partial<ChangeInvoiceRow['lines'][number]> = {}): ChangeInvoiceRow => {
	const base = invoiceRow('10');
	const subtotal = line.subtotal ?? 2051.13;

	return {
		...base,
		id: `inv-${ym}`,
		invoice_number: null,
		status: 'Por Emitir',
		issue_date: issue,
		due_date: issue,
		contract_currency: 'USD',
		invoice_currency: 'USD',
		tax_rate: 0,
		subtotal,
		vat: 0,
		amount_invoice: subtotal,
		total_invoice: subtotal,
		lines: [
			{
				...base.lines[0],
				id: `line-${ym}`,
				invoice_id: `inv-${ym}`,
				contract_item_id: ITEM,
				description: `PATHFINDER+ ${ym}`,
				quantity: 103,
				unit_price: UNIT,
				unit_price_invoice: UNIT,
				subtotal,
				subtotal_invoice: subtotal,
				tax_amount: 0,
				tax_amount_invoice: 0,
				total: subtotal,
				total_invoice: subtotal,
				billing_period_start: `${ym}-01`,
				billing_period_end: `${ym}-${String(lastDay(ym)).padStart(2, '0')}`,
				unit_of_measure: 'Vehículo',
				...line,
			},
		],
	};
};
/** Las 12 Por Emitir como están en producción: octubre el 09-12, noviembre el 17-12 (101 u a mano) y el resto el 1 del mes siguiente. */
const ecuadorInvoices = () =>
	months.map((ym) =>
		ym === '2026-10'
			? pendingInvoice(ym, '2026-12-09')
			: ym === '2026-11'
				? pendingInvoice(ym, '2026-12-17', { quantity: 101, subtotal: 1962.98, quantity_source: 'manual' })
				: pendingInvoice(ym)
	);
const ecuador = (overrides: Partial<ChangeContext> = {}): ChangeContext =>
	context({
		contract: contractRow({
			contract_number: 'CTR-2026-433-ECUADOR',
			contract_currency: 'USD',
			invoice_currency: 'USD',
			system_currency: 'USD',
			company_currency: 'USD',
			billing_anchor_day: null,
			contract_end_date: '2027-09-30',
			total_value: 24613.58,
			company: { ...contractRow().company, country: 'Mexico', tax_rate: '0', currency: 'USD' },
		}),
		items: [
			itemRow({
				id: ITEM,
				product_name: 'PATHFINDER+',
				categoria: 'UPSELL',
				related_item_id: null,
				item_type: 'Variable',
				unit_of_measure: 'Vehículo',
				quantity: 103,
				unit_price: UNIT,
				annual_unit_price: 238.9668,
				monthly_price: 2051.13,
				billing_period_price: 2051.13,
				price: 24613.58,
				final_price: 24613.58,
				billing_method: 'Vencido',
				start_date: '2026-10-01',
				end_date: '2027-09-30',
				booking_date: '2026-10-01',
				currency: 'USD',
			}),
		],
		invoices: ecuadorInvoices(),
		billable_metrics: new Map([[METRIC, 'active']]),
		today: '2026-12-21',
		...overrides,
	});
/** Por Emitir a la que va cada período rehecho (`create_invoices.merge_into`, en el orden de las facturas del generador). */
const destinations = (plan: ChangePlan) =>
	Object.fromEntries(
		ops(plan, 'create_invoices').flatMap((op) =>
			op.invoices.map((invoice: { billing_period_start: string }, index: number) => [
				invoice.billing_period_start.slice(0, 7),
				op.merge_into[index],
			])
		)
	);

describe('modelo de precio con facturas por emitir reprogramadas (Ransa Ecuador CTR-2026-433-ECUADOR, 21-12)', () => {
	describe('corregir el modelo mal cargado (item_update con price)', () => {
		const correction = (item: Record<string, unknown> = {}) =>
			request({ type: 'item_update', items: [{ item_id: ITEM, price: metered, ...item }] } as never, {
				effective_date: '2026-12-21',
				reason: 'Era por consumo',
			});

		it('cada período vuelve a la factura que ya lo cobraba: octubre a la del 09-12 y noviembre a la del 17-12; nada se crea ni se anula', () => {
			const plan = planChange(ecuador(), correction());

			expect(plan.preview.blockers).toEqual([]);
			expect(destinations(plan)).toEqual(Object.fromEntries(months.map((ym) => [ym, `inv-${ym}`])));
			expect(plan.preview.invoices.created).toEqual([]);
			expect(plan.preview.invoices.cancelled).toEqual([]);
			expect(ops(plan, 'cancel_invoice')).toEqual([]);
			// Las fechas de emisión no cambian: la vista previa nombra cada factura por la suya.
			const updated = Object.fromEntries(plan.preview.invoices.updated.map((row) => [row.id, row.issue_date]));

			expect(updated['inv-2026-10']).toBe('2026-12-09');
			expect(updated['inv-2026-11']).toBe('2026-12-17');
			expect(updated['inv-2026-12']).toBe('2027-01-01');
			// La línea editada a mano se reemplaza por la del modelo correcto (aviso de siempre), en su misma factura.
			expect(ops(plan, 'delete_line').map((op) => op.line_id)).toEqual(months.map((ym) => `line-${ym}`));
			expect(codes(plan)).toContain('manual_edit_replaced');
			expect(codes(plan)).not.toContain('manual_edit_kept');
		});

		it('sin facturas reprogramadas todo sigue igual: cada período en su factura del 1 del mes siguiente', () => {
			const plan = planChange(ecuador({ invoices: months.map((ym) => pendingInvoice(ym)) }), correction());

			expect(destinations(plan)).toEqual(Object.fromEntries(months.map((ym) => [ym, `inv-${ym}`])));
			expect(plan.preview.invoices.created).toEqual([]);
			expect(plan.preview.invoices.cancelled).toEqual([]);
		});

		it('dos facturas por emitir en el mismo mes: cada línea vuelve a la suya, no a la primera del mes', () => {
			// El período de diciembre también se reprogramó, al 15-02-2027: febrero queda con dos Por Emitir (la del 01-02, que cobra enero, y
			// la del 15-02) y enero sin ninguna.
			const invoices = ecuadorInvoices().map((invoice) => (invoice.id === 'inv-2026-12' ? { ...invoice, issue_date: '2027-02-15' } : invoice));
			const plan = planChange(ecuador({ invoices }), correction());

			expect(destinations(plan)).toEqual(Object.fromEntries(months.map((ym) => [ym, `inv-${ym}`])));
			expect(plan.preview.invoices.created).toEqual([]);
			expect(plan.preview.invoices.cancelled).toEqual([]);
		});

		it('si además cambia el modo de cobro, las fechas siguen al modo nuevo (regla del mes): anticipado → vencido corre un mes', () => {
			const advance = ecuador({ invoices: months.map((ym) => pendingInvoice(ym, `${ym}-01`)) });

			advance.items = advance.items.map((item) => ({ ...item, billing_method: 'Anticipado' }));
			const plan = planChange(advance, correction({ billing_method: 'Vencido' }));

			expect(plan.preview.blockers).toEqual([]);
			// Octubre (vencido: se emite el 01-11) va a la factura del 01-11; la del 01-10 queda sin líneas y se anula; septiembre de 2027 nace el 01-10-2027.
			expect(destinations(plan)['2026-10']).toBe('inv-2026-11');
			expect(plan.preview.invoices.cancelled.map((row) => row.id)).toEqual(['inv-2026-10']);
			expect(plan.preview.invoices.created.map((row) => row.issue_date)).toEqual(['2027-10-01']);
		});
	});

	describe('cambiar el modelo de precio (price_model_change)', () => {
		const change = (item: Record<string, unknown> = {}, effective = '2026-10-01') =>
			request({ type: 'price_model_change', items: [{ item_id: ITEM, price: metered, ...item }] } as never, {
				effective_date: effective,
				reason: 'Pasa a consumo',
			});

		it('desde el 01-10 (corta en noviembre): noviembre vuelve a la del 17-12 y reemplaza la línea editada a mano; no se crea otra factura de noviembre', () => {
			const plan = planChange(ecuador(), change());
			const from = months.slice(1);

			expect(plan.preview.blockers).toEqual([]);
			expect(destinations(plan)).toEqual(Object.fromEntries(from.map((ym) => [ym, `inv-${ym}`])));
			expect(plan.preview.invoices.created).toEqual([]);
			expect(plan.preview.invoices.cancelled).toEqual([]);
			// Octubre queda como estaba (período anterior al corte); noviembre pierde su línea a mano y recibe la del modelo nuevo.
			expect(ops(plan, 'delete_line').map((op) => op.line_id)).toEqual(from.map((ym) => `line-${ym}`));
			expect(codes(plan)).toContain('manual_edit_replaced');
			expect(codes(plan)).not.toContain('manual_edit_kept');
			expect(plan.preview.invoices.updated.find((row) => row.id === 'inv-2026-11')?.issue_date).toBe('2026-12-17');
		});

		it('solo el modo de cobro (vencido → anticipado) no usa el período: las fechas siguen al modo nuevo y la línea a mano no queda duplicada', () => {
			const plan = planChange(
				ecuador(),
				request({ type: 'price_model_change', items: [{ item_id: ITEM, billing_method: 'Anticipado' }] } as never, {
					effective_date: '2026-10-01',
					reason: 'Cobro anticipado',
				})
			);

			expect(plan.preview.blockers).toEqual([]);
			expect(ops(plan, 'delete_line').map((op) => op.line_id)).toContain('line-2026-11');
			expect(codes(plan)).not.toContain('manual_edit_kept');
			// Ninguna factura queda con dos líneas del mismo período de noviembre.
			const november = ops(plan, 'create_invoices').flatMap((op) =>
				op.invoices.filter((invoice: { billing_period_start: string }) => invoice.billing_period_start === '2026-11-01')
			);

			expect(november).toHaveLength(1);
		});
	});

	/**
	 * Pregunta de soporte del 29-12 (SimpliRoute CTR-2026-86, WATCHTOWER anticipado): la factura de origen de un período está dentro de una
	 * unificada que se adelantó (origen del 01-11, unificada del 18-10) y ya tiene borrador en el ERP. El cambio queda bloqueado y, mientras
	 * tanto, la vista previa muestra ese período como factura nueva: el origen no es editable y no recibe la línea. Con el borrador
	 * restablecido el origen vuelve a ser editable y el período regresa a él: no se duplica.
	 */
	describe('período dentro de una unificada adelantada', () => {
		const volume = { model: 'volume', quantity_type: 'fixed', tiers: [{ from: 1, to: null, per_unit_amount: UNIT, flat_amount: 0 }] };
		const withUnified = (state: 'in_erp' | 'editable') => {
			const advance = ecuador({ today: '2026-10-05' });
			const pending = months.map((ym) => pendingInvoice(ym, `${ym}-01`));
			const november = pending.find((invoice) => invoice.id === 'inv-2026-11')!;

			advance.items = advance.items.map((item) => ({ ...item, billing_method: 'Anticipado' }));
			advance.invoices = [
				...pending.map((invoice) =>
					invoice === november
						? {
								...invoice,
								is_active: false,
								consolidated_into_invoice_id: 'uni-11',
								unified_issue_date: '2026-10-18',
								unified_state: state,
							}
						: invoice
				),
				{
					...november,
					id: 'uni-11',
					invoice_type: 'Unificada',
					issue_date: '2026-10-18',
					odoo_invoice_id: state === 'in_erp' ? 204506 : null,
					lines: november.lines.map((line) => ({ ...line, id: 'uni-line-2026-11', invoice_id: 'uni-11' })),
				} as ChangeInvoiceRow,
			];

			return planChange(
				advance,
				request({ type: 'price_model_change', items: [{ item_id: ITEM, price: volume }] } as never, {
					effective_date: '2026-10-01',
					reason: 'Pasa a volumen',
				})
			);
		};

		it('con borrador en el ERP el cambio se bloquea; la vista previa muestra el período como factura nueva porque el origen no se puede tocar', () => {
			const plan = withUnified('in_erp');

			expect(plan.preview.blockers.map((blocker) => blocker.code)).toContain('unified_invoice_in_erp');
			expect(ops(plan, 'delete_line').map((op) => op.line_id)).not.toContain('line-2026-11');
			expect(plan.preview.invoices.created.map((row) => row.issue_date)).toEqual(['2026-11-01']);
		});

		it('con el borrador restablecido el período vuelve a su factura de origen: nada se crea ni se anula', () => {
			const plan = withUnified('editable');

			expect(plan.preview.blockers).toEqual([]);
			expect(codes(plan)).toContain('unified_resync');
			expect(destinations(plan)).toEqual(Object.fromEntries(months.slice(1).map((ym) => [ym, `inv-${ym}`])));
			expect(ops(plan, 'delete_line').map((op) => op.line_id)).toContain('line-2026-11');
			expect(plan.preview.invoices.created).toEqual([]);
			expect(plan.preview.invoices.cancelled).toEqual([]);
		});
	});
});
