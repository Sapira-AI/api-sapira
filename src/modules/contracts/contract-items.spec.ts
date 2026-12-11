import { buildItemGroups, type ContractItem, deriveItemStatus, type PricedItemFields, productLineAt } from './contract-items';

const today = '2026-09-25';

const item = (overrides: Partial<ContractItem> & { id: string }): ContractItem => ({
	product_id: 'p-1',
	product_name: 'LICENCIA',
	account: null,
	item_type: 'Licencia',
	categoria: 'NEW',
	unit_of_measure: 'Usuario',
	quantity: 1,
	unit_price: 10,
	price_entry_mode: 'monthly',
	annual_unit_price: null,
	discount_type: null,
	discount_value: null,
	monthly_price: 10,
	billing_period_price: 10,
	final_price: 120,
	term_months: 12,
	billing_frequency: 'Mensual',
	billing_method: 'Anticipado',
	is_recurring: true,
	start_date: '2026-01-01',
	end_date: '2026-12-31',
	booking_date: null,
	churn_date: null,
	related_item_id: null,
	renews_item_id: null,
	renewed_by_item_id: null,
	auto_renew: false,
	currency: 'USD',
	status: 'active',
	...overrides,
});

describe('deriveItemStatus', () => {
	it('marca churned por churn_date o por categoría CHURN', () => {
		expect(deriveItemStatus(item({ id: 'a', churn_date: '2026-10-01' }), today)).toBe('churned');
		expect(deriveItemStatus(item({ id: 'b', categoria: 'CHURN' }), today)).toBe('churned');
	});

	it('marca renewed si otro ítem lo renovó y ya terminó', () => {
		expect(deriveItemStatus(item({ id: 'a', renewed_by_item_id: 'x', end_date: '2026-06-30' }), today)).toBe('renewed');
		// Renovado pero aún vigente: sigue activo hasta su fin.
		expect(deriveItemStatus(item({ id: 'b', renewed_by_item_id: 'x' }), today)).toBe('active');
	});

	it('distingue futuro, terminado y activo', () => {
		expect(deriveItemStatus(item({ id: 'a', start_date: '2026-10-01' }), today)).toBe('future');
		expect(deriveItemStatus(item({ id: 'b', end_date: '2026-09-24' }), today)).toBe('ended');
		expect(deriveItemStatus(item({ id: 'c', end_date: today }), today)).toBe('active');
		expect(deriveItemStatus(item({ id: 'd', end_date: null }), today)).toBe('active');
	});
});

describe('buildItemGroups (ítem madre)', () => {
	it('base 5 + upsell 1 = 6, MRR y monto por factura suman', () => {
		const [group] = buildItemGroups(
			[
				item({ id: 'base', quantity: 5, monthly_price: 50, billing_period_price: 50 }),
				item({
					id: 'up',
					categoria: 'UPSELL',
					quantity: 1,
					monthly_price: 10,
					billing_period_price: 10,
					related_item_id: 'base',
					start_date: '2026-05-01',
				}),
			],
			today
		);

		expect(group.quantity).toBe(6);
		expect(group.mrr).toBe(60);
		expect(group.amount_per_invoice).toBe(60);
		expect(group.unit_effective).toBe(10);
		expect(group.item_ids).toEqual(['base', 'up']);
		expect(group.start_date).toBe('2026-01-01');
	});

	it('un ajuste de precio (misma cantidad que su relacionado) aporta 0 a la cantidad pero suma MRR', () => {
		const [group] = buildItemGroups(
			[
				item({ id: 'base', quantity: 5, monthly_price: 50 }),
				item({ id: 'price', categoria: 'UPSELL', quantity: 5, monthly_price: 25, related_item_id: 'base', start_date: '2026-06-01' }),
			],
			today
		);

		expect(group.quantity).toBe(5);
		expect(group.mrr).toBe(75);
		expect(group.unit_effective).toBe(15);
	});

	it('un downsell resta cantidad', () => {
		const [group] = buildItemGroups(
			[
				item({ id: 'base', quantity: 10, monthly_price: 100 }),
				item({ id: 'down', categoria: 'DOWNSELL', quantity: 3, monthly_price: -30, related_item_id: 'base', start_date: '2026-07-01' }),
			],
			today
		);

		expect(group.quantity).toBe(7);
		expect(group.mrr).toBe(70);
		expect(group.unit_effective).toBe(10);
	});

	it('un ítem con inicio futuro no cuenta en el estado vigente', () => {
		const [group] = buildItemGroups(
			[
				item({ id: 'base', quantity: 5, monthly_price: 50, billing_period_price: 50 }),
				item({
					id: 'future',
					categoria: 'UPSELL',
					quantity: 2,
					monthly_price: 20,
					billing_period_price: 20,
					related_item_id: 'base',
					start_date: '2026-11-01',
				}),
			],
			today
		);

		expect(group.quantity).toBe(5);
		expect(group.mrr).toBe(50);
		expect(group.amount_per_invoice).toBe(50);
		// Sigue en el desplegable del grupo.
		expect(group.item_ids).toContain('future');
	});

	it('la cuenta separa grupos aunque el producto coincida', () => {
		const groups = buildItemGroups(
			[
				item({ id: 'a', account: 'Cuenta 1' }),
				item({ id: 'b', account: ' Cuenta 2 ' }),
				item({ id: 'c', account: 'Cuenta 1', categoria: 'UPSELL', related_item_id: 'a' }),
			],
			today
		);

		expect(groups).toHaveLength(2);
		expect(groups.map((group) => group.account)).toEqual(['Cuenta 1', 'Cuenta 2']);
		expect(groups[0].item_ids).toEqual(['a', 'c']);
	});

	it('deja fuera los no recurrentes y los grupos sin ítems vigentes', () => {
		const groups = buildItemGroups(
			[
				item({ id: 'setup', product_name: 'IMPLEMENTACION', is_recurring: false }),
				item({ id: 'old', product_name: 'SOPORTE', end_date: '2026-03-31' }),
				item({ id: 'lic' }),
			],
			today
		);

		expect(groups.map((group) => group.product_name)).toEqual(['LICENCIA']);
	});

	describe('ítem madre por vínculo (Domi 12-10)', () => {
		it('mismo producto + cuenta con madres sin relación (S04654: 9 a 130.000, 153.148,8 y 187.872) → un grupo por madre, marcados split', () => {
			const groups = buildItemGroups(
				[
					item({ id: 'old-1', unit_price: 130000, end_date: '2026-06-30' }),
					item({ id: 'r1', categoria: 'RENEWAL', renews_item_id: 'old-1', quantity: 9, monthly_price: 1170000, start_date: '2026-07-01' }),
					item({ id: 'r2', categoria: 'RENEWAL', quantity: 9, monthly_price: 1378339.2, start_date: '2026-07-01' }),
					item({ id: 'r3', categoria: 'RENEWAL', quantity: 9, monthly_price: 1690848, start_date: '2026-07-01' }),
					item({
						id: 'down',
						categoria: 'DOWNSELL',
						related_item_id: 'r2',
						quantity: 7,
						monthly_price: -1072041.6,
						start_date: '2026-07-15',
					}),
				],
				today
			);

			expect(groups.map((group) => [group.root_item_id, group.split, group.quantity, group.mrr])).toEqual(
				expect.arrayContaining([
					['old-1', true, 9, 1170000],
					['r2', true, 2, 306297.6],
					['r3', true, 9, 1690848],
				])
			);
			expect(groups.find((group) => group.root_item_id === 'old-1')!.item_ids).toEqual(['old-1', 'r1']);
			expect(new Set(groups.map((group) => group.key)).size).toBe(3);
		});

		it('con una sola madre el grupo y su clave son los de siempre; un upsell sin vínculo va con la madre más reciente', () => {
			const groups = buildItemGroups(
				[item({ id: 'base' }), item({ id: 'orphan', categoria: 'UPSELL', quantity: 2, monthly_price: 20, start_date: '2026-05-01' })],
				today
			);

			expect(groups).toHaveLength(1);
			expect(groups[0]).toMatchObject({ key: 'LICENCIA|', split: false, root_item_id: 'base', quantity: 3 });
		});
	});

	it('usa el fin más próximo del ámbito y cruza con la próxima factura por emitir', () => {
		const [group] = buildItemGroups(
			[
				item({ id: 'base', quantity: 2, monthly_price: 2.5, billing_period_price: 30, end_date: '2027-03-31' }),
				item({
					id: 'up',
					categoria: 'UPSELL',
					quantity: 1,
					monthly_price: 0,
					billing_period_price: 0,
					end_date: '2026-12-31',
					related_item_id: 'base',
				}),
			],
			today,
			[
				{ invoice_id: 'pe-2', issue_date: '2026-11-01', contract_item_id: 'base', subtotal: 99 },
				{ invoice_id: 'pe-1', issue_date: '2026-10-01', contract_item_id: 'base', subtotal: 20 },
				{ invoice_id: 'pe-1', issue_date: '2026-10-01', contract_item_id: 'up', subtotal: 10.03 },
				{ invoice_id: 'pe-1', issue_date: '2026-10-01', contract_item_id: 'other', subtotal: 500 },
			]
		);

		expect(group.end_date).toBe('2026-12-31');
		expect(group.next_invoice).toEqual({ id: 'pe-1', issue_date: '2026-10-01', amount: 30.03, matches: true });
	});

	it('next_period_start: el inicio del próximo período por emitir que aún no empieza, no la emisión de la factura (Reutter 30-11)', () => {
		// Hoy 28-09. La factura de octubre está reprogramada al 23-10: el próximo período parte el 01-10, no el 23-10.
		const [reprogramada] = buildItemGroups([item({ id: 'base' })], today, [
			{ invoice_id: 'pe-11', issue_date: '2026-11-01', contract_item_id: 'base', subtotal: 20, period_start: '2026-11-01' },
			{ invoice_id: 'pe-10', issue_date: '2026-10-23', contract_item_id: 'base', subtotal: 20, period_start: '2026-10-01' },
		]);

		expect(reprogramada.next_invoice?.issue_date).toBe('2026-10-23');
		expect(reprogramada.next_period_start).toBe('2026-10-01');
		// Mes vencido: la próxima factura (01-10) cobra septiembre, que ya empezó; el próximo período que no empieza es octubre.
		const [vencido] = buildItemGroups([item({ id: 'base' })], today, [
			{ invoice_id: 'pe-09', issue_date: '2026-10-01', contract_item_id: 'base', subtotal: 20, period_start: '2026-09-01' },
			{ invoice_id: 'pe-10', issue_date: '2026-11-01', contract_item_id: 'base', subtotal: 20, period_start: '2026-10-01' },
		]);

		expect(vencido.next_period_start).toBe('2026-10-01');
		// Sin períodos por emitir que empiecen después de hoy: null.
		expect(buildItemGroups([item({ id: 'base' })], today, [])[0].next_period_start).toBeNull();
	});

	it('marca que la próxima factura no coincide si difiere más de 0,05', () => {
		const [group] = buildItemGroups([item({ id: 'base', billing_period_price: 30 })], today, [
			{ invoice_id: 'pe-1', issue_date: '2026-10-01', contract_item_id: 'base', subtotal: 30.1 },
		]);

		expect(group.next_invoice?.matches).toBe(false);
	});

	describe('precio del grupo', () => {
		const price = (id: string) => ({
			id,
			name: `Precio ${id}`,
			version: 1,
			status: 'active',
			list_price_id: null,
			model: 'graduated' as const,
			quantity_type: 'fixed' as const,
			billable_metric_id: null,
			unit_amount: null,
			tiers: [],
			package_size: null,
			package_amount: null,
			seat_minimum_quantity: 0,
			free_units: 0,
			minimum_amount: null,
			cap_amount: null,
			invoice_line_mode: 'single' as const,
			charge_flat_when_free: false,
		});
		const fields = (id: string | null): PricedItemFields => ({
			price: id ? price(id) : null,
			metric: null,
			catalog_price: id ? { id: `lp-${id}`, name: 'Lista', version: 2 } : null,
			uses_price_model: Boolean(id),
		});

		it('resume el precio si todos los vigentes lo comparten; si no, null pero uses_price_model', () => {
			const priced = new Map<string, PricedItemFields>([
				['base', fields('p-1')],
				['up', fields('p-1')],
				['ended', fields('p-2')],
				['other', fields('p-1')],
				['plain', fields(null)],
			]);
			const groups = buildItemGroups(
				[
					item({ id: 'base' }),
					item({ id: 'up', categoria: 'UPSELL', related_item_id: 'base', start_date: '2026-05-01' }),
					item({ id: 'ended', end_date: '2026-03-31' }),
					item({ id: 'other', product_name: 'MIXTO' }),
					item({ id: 'plain', product_name: 'MIXTO', categoria: 'UPSELL', related_item_id: 'other' }),
				],
				today,
				[],
				(row) => priced.get(row.id)
			);
			const byName = Object.fromEntries(groups.map((group) => [group.product_name, group]));

			expect(byName.LICENCIA).toMatchObject({ uses_price_model: true, price: { id: 'p-1' }, catalog_price: { id: 'lp-p-1', version: 2 } });
			expect(byName.MIXTO).toMatchObject({ uses_price_model: true, price: null, metric: null, catalog_price: null });
		});

		it('sin precios (otros lectores) el grupo no declara modelo', () => {
			const [group] = buildItemGroups([item({ id: 'a' })], today);

			expect(group).toMatchObject({ price: null, metric: null, catalog_price: null, uses_price_model: false });
		});
	});

	describe('tipo de ajuste explícito (soporte SimpliRoute EOX S02655 / S07273, 29-11)', () => {
		// El caso real: RENEWAL 2 × 1,45 + UPSELL 2 × 1,45 desde el 12-11. La tabla mostraba 2 y eran 4.
		const eox = (kind?: 'quantity' | 'price' | 'price_and_quantity') => [
			item({
				id: 'base',
				categoria: 'RENEWAL',
				quantity: 2,
				unit_price: 1.45,
				monthly_price: 2.9,
				billing_period_price: 2.9,
				start_date: '2026-04-28',
			}),
			item({
				id: 'up',
				categoria: 'UPSELL',
				quantity: 2,
				unit_price: 1.45,
				monthly_price: 2.9,
				billing_period_price: 2.9,
				related_item_id: 'base',
				start_date: '2026-09-12',
				...(kind ? { adjustment_kind: kind } : {}),
			}),
		];

		it('upsell de la misma cantidad que su ítem, marcado como cantidad: suma (2 + 2 = 4 a 1,45)', () => {
			const [group] = buildItemGroups(eox('quantity'), today);

			expect(group.quantity).toBe(4);
			expect(group.mrr).toBe(5.8);
			expect(group.unit_effective).toBeCloseTo(1.45, 6);
		});

		it('el mismo ajuste sin marca cae a la heurística de siempre (no suma): por eso los existentes se marcan', () => {
			const [group] = buildItemGroups(eox(), today);

			expect(group.quantity).toBe(2);
			expect(group.unit_effective).toBeCloseTo(2.9, 6);
		});

		it('ajuste de precio marcado: no suma, aunque su cantidad no sea la del ítem relacionado (precio después de un cambio de cantidad)', () => {
			const [group] = buildItemGroups(
				[
					item({ id: 'base', quantity: 44, monthly_price: 38332.8 }),
					item({
						id: 'up',
						categoria: 'UPSELL',
						quantity: 1,
						monthly_price: 871.2,
						related_item_id: 'base',
						start_date: '2026-03-01',
						adjustment_kind: 'quantity',
					}),
					// Sube el precio de las 45 unidades: su cantidad (45) no es la del ítem base (44). Sin marca sumaba 45 unidades más.
					item({
						id: 'price',
						categoria: 'UPSELL',
						quantity: 45,
						monthly_price: 405,
						related_item_id: 'base',
						start_date: '2026-06-01',
						adjustment_kind: 'price',
					}),
				],
				today
			);

			expect(group.quantity).toBe(45);
			expect(group.mrr).toBe(39609);
		});

		it('una marca que la base no conoce se trata como sin marca', () => {
			const [group] = buildItemGroups(
				[
					item({ id: 'base', quantity: 5, monthly_price: 50 }),
					item({ id: 'x', categoria: 'UPSELL', quantity: 5, monthly_price: 25, related_item_id: 'base', adjustment_kind: 'otro' as never }),
				],
				today
			);

			expect(group.quantity).toBe(5);
		});

		it('renegociación (cantidad y precio): cuenta las unidades; cruzada (sube la cantidad y baja el MRR) llega con cantidad negativa', () => {
			const [up] = buildItemGroups(
				[
					item({ id: 'base', quantity: 44, monthly_price: 38332.8 }),
					item({
						id: 'reneg',
						categoria: 'UPSELL',
						quantity: 5,
						monthly_price: 3915,
						related_item_id: 'base',
						adjustment_kind: 'price_and_quantity',
					}),
				],
				today
			);
			const [crossed] = buildItemGroups(
				[
					item({ id: 'base', quantity: 100, monthly_price: 1000 }),
					// 100 × 10 → 120 × 7: MRR −160 (DOWNSELL) con Δcantidad +20 → `unifiedDelta` guarda −20.
					item({
						id: 'reneg',
						categoria: 'DOWNSELL',
						quantity: -20,
						monthly_price: -160,
						related_item_id: 'base',
						adjustment_kind: 'price_and_quantity',
					}),
				],
				today
			);

			expect(up.quantity).toBe(49);
			expect(crossed.quantity).toBe(120);
			expect(crossed.unit_effective).toBeCloseTo(7, 6);
		});

		it('downsell parcial marcado como cantidad: resta', () => {
			const [group] = buildItemGroups(
				[
					item({ id: 'base', quantity: 10, monthly_price: 100 }),
					item({
						id: 'down',
						categoria: 'DOWNSELL',
						quantity: 3,
						monthly_price: -30,
						related_item_id: 'base',
						adjustment_kind: 'quantity',
					}),
				],
				today
			);

			expect(group.quantity).toBe(7);
			expect(group.unit_effective).toBe(10);
		});

		it('baja total: con la base dada de baja el producto no forma grupo; el espejo marcado no lo revive', () => {
			const groups = buildItemGroups(
				[
					item({ id: 'base', quantity: 10, monthly_price: 100, churn_date: '2026-08-31' }),
					item({
						id: 'mirror',
						categoria: 'CHURN',
						quantity: 10,
						monthly_price: -100,
						related_item_id: 'base',
						start_date: '2026-09-01',
						adjustment_kind: 'quantity',
					}),
				],
				today
			);

			expect(groups).toEqual([]);
		});

		it('renovación que absorbe ajustes: el RENEWAL nace con la cantidad vigente y su ajuste de precio no suma unidades', () => {
			const [group] = buildItemGroups(
				[
					item({ id: 'old', quantity: 2, monthly_price: 2.9, end_date: '2026-08-31', renewed_by_item_id: 'ren' }),
					item({
						id: 'old-up',
						categoria: 'UPSELL',
						quantity: 2,
						monthly_price: 2.9,
						related_item_id: 'old',
						end_date: '2026-08-31',
						adjustment_kind: 'quantity',
					}),
					item({
						id: 'ren',
						categoria: 'RENEWAL',
						quantity: 4,
						monthly_price: 5.8,
						start_date: '2026-09-01',
						end_date: '2027-08-31',
						renews_item_id: 'old',
					}),
					item({
						id: 'ren-price',
						categoria: 'UPSELL',
						quantity: 4,
						monthly_price: 0.4,
						related_item_id: 'ren',
						start_date: '2026-09-01',
						end_date: '2027-08-31',
						adjustment_kind: 'price',
					}),
				],
				today
			);

			expect(group.quantity).toBe(4);
			expect(group.mrr).toBe(6.2);
		});

		it('reactivación clasificada como UPSELL (su relacionado está dado de baja): cuenta sus unidades', () => {
			const [group] = buildItemGroups(
				[
					item({ id: 'gone', quantity: 3, monthly_price: 30, churn_date: '2026-03-31', end_date: '2026-12-31' }),
					item({
						id: 'back',
						categoria: 'UPSELL',
						quantity: 3,
						monthly_price: 30,
						related_item_id: 'gone',
						start_date: '2026-08-01',
						adjustment_kind: 'quantity',
					}),
				],
				today
			);

			expect(group.quantity).toBe(3);
			expect(group.unit_effective).toBe(10);
		});
	});
});

/**
 * El producto en una fecha (función única, 11-12). Forma de S07273 (SimpliRoute): un PATHFINDER+ de 1 unidad (01-09 → 31-12-2026) con una
 * ampliación de cantidad desde el 25-11 y un ajuste de precio desde el 01-12, renovado en un ítem de 2 unidades para 2027; y otro
 * PATHFINDER+ de 25 unidades que terminó el 31-08 sin renovarse (otra madre del mismo producto).
 */
describe('productLineAt (el producto en una fecha)', () => {
	const base = item({ id: 'base', start_date: '2026-09-01', end_date: '2026-12-31', renewed_by_item_id: 'ren' });
	const ampliacion = item({
		id: 'up-qty',
		categoria: 'UPSELL',
		related_item_id: 'base',
		adjustment_kind: 'quantity',
		start_date: '2026-11-25',
		end_date: '2026-12-31',
		renewed_by_item_id: 'ren',
	});
	const precio = item({
		id: 'up-price',
		categoria: 'UPSELL',
		related_item_id: 'base',
		adjustment_kind: 'price',
		start_date: '2026-12-01',
		end_date: '2026-12-31',
	});
	const renovacion = item({ id: 'ren', categoria: 'RENEWAL', start_date: '2027-01-01', end_date: '2027-12-31', renews_item_id: 'base' });
	const ajusteRenovacion = item({ id: 'ren-up', categoria: 'UPSELL', related_item_id: 'ren', start_date: '2027-01-01', end_date: '2027-12-31' });
	const terminado = item({ id: 'old', categoria: 'RENEWAL', quantity: 25, start_date: '2026-08-01', end_date: '2026-08-31' });
	const items = [terminado, base, ampliacion, precio, renovacion, ajusteRenovacion];

	it('producto ya renovado y todavía vigente: en diciembre lo representa el ítem de 2026; en enero, el de su renovación', () => {
		expect(productLineAt(items, 'base', '2026-12-11')).toMatchObject({
			item: { id: 'base' },
			item_ids: ['base', 'up-qty', 'up-price'],
			chain_ids: ['base', 'ren'],
			head_item_id: 'ren',
			start_date: '2026-09-01',
			end_date: '2026-12-31',
			ended: false,
		});
		expect(productLineAt(items, 'base', '2027-01-01')).toMatchObject({
			item: { id: 'ren' },
			item_ids: ['ren', 'ren-up'],
			start_date: '2027-01-01',
			end_date: '2027-12-31',
		});
	});

	it('da lo mismo por cuál fila del producto se pregunte: el ítem de 2026, uno de sus ajustes o el de la renovación', () => {
		const answers = ['base', 'up-qty', 'up-price', 'ren', 'ren-up'].map((id) => productLineAt(items, id, '2026-12-11'));

		for (const answer of answers) expect(answer).toMatchObject({ item: { id: 'base' }, head_item_id: 'ren', chain_ids: ['base', 'ren'] });
	});

	it('antes del primer tramo responde el primero; otra madre del mismo producto es otro producto', () => {
		expect(productLineAt(items, 'ren', '2026-01-01')).toMatchObject({ item: { id: 'base' } });
		expect(productLineAt(items, 'old', '2026-12-11')).toMatchObject({
			item: { id: 'old' },
			item_ids: ['old'],
			chain_ids: ['old'],
			head_item_id: 'old',
		});
	});

	it('terminado: su último tramo acabó antes de la fecha y nadie lo renovó ni registró su baja', () => {
		expect(productLineAt(items, 'old', '2026-12-11')?.ended).toBe(true);
		expect(productLineAt(items, 'old', '2026-08-31')?.ended).toBe(false);
		// Con baja registrada no está "terminado sin resolver".
		expect(productLineAt([{ ...terminado, churn_date: '2026-08-31' }], 'old', '2026-12-11')?.ended).toBe(false);
		// Renovado: el producto sigue en su renovación.
		expect(productLineAt(items, 'base', '2027-06-01')?.ended).toBe(false);
	});

	it('vínculo de un solo lado (datos anteriores): arma la cadena con `renews_item_id` o con `renewed_by_item_id`', () => {
		const soloAtras = [{ ...base, renewed_by_item_id: null }, renovacion];
		const soloAdelante = [base, { ...renovacion, renews_item_id: null }];

		for (const rows of [soloAtras, soloAdelante]) {
			expect(productLineAt(rows, 'base', '2026-12-11')).toMatchObject({ chain_ids: ['base', 'ren'], head_item_id: 'ren' });
			expect(productLineAt(rows, 'ren', '2027-01-01')).toMatchObject({ item: { id: 'ren' }, chain_ids: ['base', 'ren'] });
		}
		expect(productLineAt(items, 'no-existe', '2026-12-11')).toBeNull();
	});

	it('el grupo del producto dice en qué ítem se guarda un cambio programado (`pact_item_id`): el de la renovación', () => {
		const groups = buildItemGroups(items, '2026-12-11');

		// Dos madres vigentes o terminadas del mismo producto: la que sigue viva es la renovada.
		expect(groups.map((group) => [group.root_item_id, group.pact_item_id])).toEqual([['base', 'ren']]);
		// Sin renovación, el propio ítem.
		expect(buildItemGroups([item({ id: 'solo' })], today)[0]).toMatchObject({ root_item_id: 'solo', pact_item_id: 'solo' });
	});
});
