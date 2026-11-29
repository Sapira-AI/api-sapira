import { type CatalogCompany, companyLabel, companyLabeler, mapCatalogCompany } from './company-label';

const company = (id: string, legal_name: string | null, country: string | null, country_code: string | null = null): CatalogCompany => ({
	id,
	legal_name,
	country,
	country_code,
});

const HOLDING = [
	company('ar', 'SimpliRoute S.A.S', 'Argentina', 'AR'),
	company('co', 'SimpliRoute S.A.S', 'Colombia', 'CO'),
	company('uy', 'SimpliRoute S.A.S', 'Uruguay', 'UY'),
	company('cl', 'SimpliRoute SpA', 'Chile', 'CL'),
];

describe('companyLabel', () => {
	it('con la razón social repetida en el holding agrega el país entre paréntesis', () => {
		expect(HOLDING.slice(0, 3).map((item) => companyLabel(item, HOLDING))).toEqual([
			'SimpliRoute S.A.S (Argentina)',
			'SimpliRoute S.A.S (Colombia)',
			'SimpliRoute S.A.S (Uruguay)',
		]);
	});

	it('con la razón social única queda igual', () => {
		expect(companyLabel(HOLDING[3], HOLDING)).toBe('SimpliRoute SpA');
	});

	it('compara sin mayúsculas ni espacios repetidos', () => {
		const list = [company('a', 'Acme  SAC', 'Perú'), company('b', 'acme sac', 'México')];

		expect(list.map((item) => companyLabel(item, list))).toEqual(['Acme  SAC (Perú)', 'acme sac (México)']);
	});

	it('sin país o sin nombre no inventa el sufijo', () => {
		const list = [company('a', 'Acme', null), company('b', 'Acme', 'Chile'), company('c', null, 'Chile')];

		expect(list.map((item) => companyLabel(item, list))).toEqual(['Acme', 'Acme (Chile)', '']);
	});
});

describe('companyLabeler', () => {
	const labelOf = companyLabeler(HOLDING);

	it('etiqueta por id', () => {
		expect(labelOf('co', 'SimpliRoute S.A.S')).toBe('SimpliRoute S.A.S (Colombia)');
		expect(labelOf('cl', 'SimpliRoute SpA')).toBe('SimpliRoute SpA');
	});

	it('sin id o con una compañía que no está en la lista conserva el nombre de la fila', () => {
		expect(labelOf(null, 'SimpliRoute S.A.S')).toBe('SimpliRoute S.A.S');
		expect(labelOf('otra', 'Otra SpA')).toBe('Otra SpA');
		expect(labelOf(undefined)).toBeNull();
	});
});

describe('mapCatalogCompany', () => {
	it('normaliza vacíos a null', () => {
		expect(mapCatalogCompany({ id: 'a', legal_name: ' Acme ', country: '', country_code: 'CL' })).toEqual({
			id: 'a',
			legal_name: 'Acme',
			country: null,
			country_code: 'CL',
		});
	});
});
