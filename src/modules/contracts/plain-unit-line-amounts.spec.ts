/**
 * Línea Por unidad simple en la moneda de la factura (F29, soporte 28-12). Casos reales de SimpliRoute en UF facturados en pesos: el neto de
 * la línea se redondeaba a 2 decimales en UF antes de convertir (una centésima de UF son unos $416) y el unitario se recalculaba desde ese
 * neto, así que el ERP (que recibe cantidad y unitario y multiplica él) cobraba distinto que cantidad × precio pactado.
 *
 * - CTR-2026-106, por emitir del 28-12-2026 (UF 41.654,38): 7,77 × 1,1 UF → $356.144,95 con unitario 45.835,90; debe ser $356.019,99 con
 *   45.819,82, el mismo unitario de la línea fija 30 × 1,1 de la misma factura.
 * - CTR-2026-114, 09-12-2026 (UF 41.412,34): 71,41 × 0,77 → $2.277.264,58; debe ser $2.277.086,50.
 * - CTR-2026-92, 11-12-2026 (UF 41.412,34): 35 × 0,605 → $877.113,36; debe ser $876.906,30.
 */
import { fixedFxAmounts, type PreviewInvoice } from './billing-engine';
import { lineAmounts } from './consumption';
import { type ContractInvoiceLineRow, fixedFxLines } from './contract-invoices';
import { type PairLine, singleRateAmounts, valuateLinesByPair } from './multicurrency';
import { plainInvoiceLine, plainLineAmounts, plainQuantityOf, priceLine } from './pricing-engine';

const perUnit = (unit: number) => ({ model: 'standard' as const, quantity_type: 'metered' as const, unit_amount: unit });
const UF_2812 = 41654.38;
const UF_1112 = 41412.34;

describe('línea Por unidad simple en la moneda de la factura (CTR-2026-106, CTR-2026-114 y CTR-2026-92)', () => {
	it('vale cantidad × unitario convertido, como lo calcula el ERP', () => {
		expect(plainLineAmounts(7.77, 1.1, UF_2812)).toEqual({ unit_price: 45819.818, subtotal: 356019.99 });
		expect(plainLineAmounts(71.41, 0.77, UF_1112)).toEqual({ unit_price: 31887.5018, subtotal: 2277086.5 });
		expect(plainLineAmounts(35, 0.605, UF_1112)).toEqual({ unit_price: 25054.4657, subtotal: 876906.3 });
	});

	it('plainQuantityOf: la línea tiene que guardar el unitario del desglose; una línea de antes del cambio (unitario recalculado) no cambia', () => {
		const breakdown = priceLine(perUnit(1.1), 7.77, 0).breakdown;

		expect(plainQuantityOf({ quantity: 7.77, unit_price: 1.1, breakdown })).toBe(7.77);
		// Como llega de la base: números en texto.
		expect(plainQuantityOf({ quantity: '7.7700', unit_price: '1.100000', breakdown })).toBe(7.77);
		// Línea guardada antes del cambio: unitario 1,100386. Se deja como está hasta que se recalcule.
		expect(plainQuantityOf({ quantity: 7.77, unit_price: 1.100386, breakdown })).toBeNull();
		// Línea de precio fijo (sin desglose) o con otra cantidad que la del desglose (facturada por partes).
		expect(plainQuantityOf({ quantity: 30, unit_price: 1.1, breakdown: null })).toBeNull();
		expect(plainQuantityOf({ quantity: 3, unit_price: 1.1, breakdown })).toBeNull();
	});

	describe('consumo con tipo de cambio conocido (`lineAmounts`)', () => {
		it('CTR-2026-106: 7,77 × 1,1 UF a pesos = 356.019,99 con unitario 45.819,818; el IVA sobre ese neto', () => {
			const amounts = lineAmounts(priceLine(perUnit(1.1), 7.77, 0), 19, UF_2812);

			expect(amounts).toMatchObject({
				unit_price_contract_currency: 1.1,
				subtotal_contract_currency: 8.55,
				unit_price_invoice_currency: 45819.818,
				subtotal_invoice_currency: 356019.99,
				tax_amount_invoice_currency: 67643.8,
				total_invoice_currency: 423663.79,
			});
		});

		it('misma moneda o sin tasa todavía: nada cambia', () => {
			expect(lineAmounts(priceLine(perUnit(19.9139), 103, 0), 0, 1)).toMatchObject({
				unit_price_invoice_currency: 19.9139,
				subtotal_invoice_currency: 2051.13,
			});
			expect(lineAmounts(priceLine(perUnit(1.1), 7.77, 0), 19, null)).toMatchObject({
				unit_price_invoice_currency: null,
				subtotal_invoice_currency: null,
			});
		});

		it('con mínimo, descuento o tramos la línea convierte su neto como siempre', () => {
			const minimum = priceLine({ ...perUnit(1.1), minimum_amount: 20 }, 7.77, 0);

			expect(lineAmounts(minimum, 19, UF_2812).subtotal_invoice_currency).toBe(833087.6);
			const discounted = priceLine(perUnit(1.1), 7.77, 10);

			// 7,69 UF × 41.654,38.
			expect(lineAmounts(discounted, 19, UF_2812).subtotal_invoice_currency).toBe(320322.18);
		});

		it('el consumo informado con su propio unitario se respeta (CTR-2026-103: 613 × 0,343 contra precio 0,35)', () => {
			const amounts = lineAmounts(priceLine(perUnit(0.35), 613, 0, { unit_price: 0.343 }), 19, 41416.172834);

			expect(amounts.unit_price_contract_currency).toBe(0.343);
			expect(amounts.subtotal_contract_currency).toBe(210.26);
			expect(amounts.subtotal_invoice_currency).toBe(plainLineAmounts(613, 0.343, 41416.172834).subtotal);
		});
	});

	describe('envío al ERP con una sola tasa (`singleRateAmounts`, la rama de siempre)', () => {
		/** La factura de CTR-2026-106 del 28-12: fija 30 × 1,1 = 33 UF y variable 7,77 × 1,1 = 8,55 UF (IVA 19 %). */
		const fixedLine = {
			quantity: '30.0000',
			unit_price_contract_currency: '1.100000',
			subtotal_contract_currency: '33.000000',
			tax_amount_contract_currency: '6.270000',
			total_contract_currency: '39.270000',
			pricing_breakdown: null,
		};
		const priced = priceLine(perUnit(1.1), 7.77, 0);
		const variableLine = (unit: string) => ({
			quantity: '7.7700',
			unit_price_contract_currency: unit,
			subtotal_contract_currency: '8.550000',
			tax_amount_contract_currency: '1.620000',
			total_contract_currency: '10.170000',
			pricing_breakdown: priced.breakdown,
		});

		it('la línea variable queda con el mismo unitario en pesos que la fija y vale cantidad × unitario', () => {
			const valued = singleRateAmounts('41.550000', [fixedLine, variableLine('1.100000')], UF_2812);

			expect(valued.lines[0].unit_price).toBeCloseTo(45819.818, 6);
			expect(valued.lines[0].subtotal).toBeCloseTo(1374594.54, 2);
			expect(valued.lines[1].unit_price).toBe(45819.818);
			expect(valued.lines[1].subtotal).toBe(356019.99);
			// IVA de la línea en proporción al suyo (1,62 de 8,55) sobre el neto nuevo.
			expect(valued.lines[1].tax).toBe(67456.42);
			expect(valued.lines[1].total).toBeCloseTo(423476.41, 2);
			// Encabezado = Σ líneas: 1.374.594,54 + 356.019,99.
			expect(valued.amount).toBeCloseTo(1730614.53, 2);
			expect(valued.total).toBeCloseTo(valued.lines[0].total + valued.lines[1].total, 2);
			expect(valued.amount + valued.vat).toBeCloseTo(valued.total, 2);
		});

		it('una línea guardada antes del cambio (unitario 1,100386) y las de precio fijo dan los mismos números de siempre', () => {
			const valued = singleRateAmounts('41.550000', [fixedLine, variableLine('1.100386')], UF_2812);

			expect(valued.lines[1].unit_price).toBeCloseTo(1.100386 * UF_2812, 6);
			expect(valued.lines[1].subtotal).toBeCloseTo(8.55 * UF_2812, 6);
			expect(valued.lines[1].tax).toBeCloseTo(1.62 * UF_2812, 6);
			expect(valued.amount).toBeCloseTo(41.55 * UF_2812, 6);
			expect(valued.vat).toBeCloseTo(7.89 * UF_2812, 6);
			expect(valued.total).toBeCloseTo(49.44 * UF_2812, 6);
		});
	});

	describe('valorización por par (`valuateLinesByPair`)', () => {
		const pair = (overrides: Partial<PairLine>): PairLine => ({
			id: 'x',
			currency: 'CLF',
			unit_price: 1.1,
			subtotal: 33,
			tax_amount: 6.27,
			period_start: '2026-12-01',
			...overrides,
		});

		it('la simple vale cantidad × unitario convertido y no recibe el residuo del par; el encabezado es la suma de las líneas', () => {
			const valuation = valuateLinesByPair(
				[pair({ id: 'fija' }), pair({ id: 'variable', subtotal: 8.55, tax_amount: 1.62, plain_quantity: 7.77 })],
				'CLP',
				() => UF_2812,
				19
			);
			const byId = Object.fromEntries(valuation.lines.map((line) => [line.id, line]));

			expect(byId.fija).toMatchObject({ unit_price: 45819.818, subtotal: 1374594.54 });
			expect(byId.variable).toMatchObject({ unit_price: 45819.818, subtotal: 356019.99, tax: 67643.8, total: 423663.79 });
			expect(valuation.invoice?.subtotal).toBe(1730614.53);
		});

		it('sin `plain_quantity` la línea convierte su neto como siempre', () => {
			const valuation = valuateLinesByPair([pair({ id: 'variable', subtotal: 8.55, tax_amount: 1.62 })], 'CLP', () => UF_2812, 19);

			expect(valuation.lines[0].subtotal).toBe(356144.95);
		});
	});

	describe('generación con tipo de cambio fijo (`fixedFxAmounts`)', () => {
		it('la línea simple vale cantidad × unitario convertido y el encabezado se mueve con ella', () => {
			const priced = priceLine(perUnit(1.1), 7.77, 0);
			const invoice = {
				subtotal: 41.55,
				tax_rate: 19,
				lines: [
					{ quantity: 30, unit_price: 1.1, subtotal: 33, tax_amount: 6.27, total: 39.27 },
					{ quantity: 7.77, unit_price: 1.1, subtotal: 8.55, tax_amount: 1.62, total: 10.17, pricing: priced },
				],
			} as unknown as Pick<PreviewInvoice, 'subtotal' | 'tax_rate' | 'lines'>;
			const amounts = fixedFxAmounts(invoice, UF_2812);

			expect(amounts.lines[0]).toMatchObject({ unit_price: 45819.818, subtotal: 1374594.54 });
			expect(amounts.lines[1]).toMatchObject({ unit_price: 45819.818, subtotal: 356019.99, tax_amount: 67643.8 });
			expect(amounts.amount).toBeCloseTo(1730614.53, 2);
			// Sin líneas simples, los números de siempre.
			const before = fixedFxAmounts({ ...invoice, lines: [invoice.lines[0]], subtotal: 33 }, UF_2812);

			expect(before).toMatchObject({ amount: 1374594.54, vat: 261172.96, total: 1635767.5 });
		});
	});

	describe('tasa fijada en la factura desde el contrato (`fixedFxLines`) y recálculo en un cambio (`plainInvoiceLine`)', () => {
		const row = (overrides: Partial<ContractInvoiceLineRow>): ContractInvoiceLineRow => ({
			id: 'x',
			quantity: 30,
			unit_price_contract_currency: 1.1,
			subtotal_contract_currency: 33,
			tax_amount_contract_currency: 6.27,
			total_contract_currency: 39.27,
			unit_price_invoice_currency: null,
			subtotal_invoice_currency: null,
			tax_amount_invoice_currency: null,
			total_invoice_currency: null,
			created_at: null,
			...overrides,
		});
		const variable = row({
			id: 'variable',
			quantity: 7.77,
			subtotal_contract_currency: 8.55,
			tax_amount_contract_currency: 1.62,
			total_contract_currency: 10.17,
			pricing_breakdown: priceLine(perUnit(1.1), 7.77, 0).breakdown,
		});

		it('la simple vale cantidad × unitario convertido; el residuo de convertir queda entre las demás líneas', () => {
			const [fixed, plain] = fixedFxLines([row({ id: 'fija' }), variable], UF_2812);

			expect(fixed.after).toMatchObject({ unit_price_invoice_currency: 45819.818, subtotal_invoice_currency: 1374594.54 });
			expect(plain.after).toMatchObject({
				unit_price_invoice_currency: 45819.818,
				subtotal_invoice_currency: 356019.99,
				tax_amount_invoice_currency: 67456.42,
				total_invoice_currency: 423476.41,
			});
		});

		it('sin desglose (línea de precio fijo o editada a mano) los números de siempre', () => {
			const [, legacy] = fixedFxLines([row({ id: 'fija' }), { ...variable, pricing_breakdown: undefined }], UF_2812);

			expect(legacy.after.subtotal_invoice_currency).toBe(356144.95);
		});

		it('plainInvoiceLine: null sin tasa, con tasa 1 o si la línea no es simple; el IVA guarda la proporción (exenta sigue exenta)', () => {
			const line = { quantity: 7.77, unit_price: 1.1, subtotal: 8.55, tax_amount: 1.62, breakdown: variable.pricing_breakdown };

			expect(plainInvoiceLine(line, null)).toBeNull();
			expect(plainInvoiceLine(line, 1)).toBeNull();
			expect(plainInvoiceLine({ ...line, breakdown: null }, UF_2812)).toBeNull();
			expect(plainInvoiceLine(line, UF_2812)).toEqual({ unit_price: 45819.818, subtotal: 356019.99, tax_amount: 67456.42, total: 423476.41 });
			expect(plainInvoiceLine({ ...line, tax_amount: 0 }, UF_2812)).toMatchObject({ tax_amount: 0, total: 356019.99 });
		});
	});
});
