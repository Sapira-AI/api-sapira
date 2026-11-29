/**
 * Nombre visible de una compañía emisora: su razón social y, **solo si otra compañía del mismo holding se llama igual**, el país entre
 * paréntesis ("SimpliRoute S.A.S (Argentina)"). Espejo de `front-sapira/lib/company-label.ts`: el front etiqueta lo que muestra y la
 * API lo que arma ella misma (hoy, el Excel de `GET /billing/invoices/export`).
 *
 * No toca `companies.legal_name` ni lo que viaja al documento tributario, al ERP o a un correo: es solo para distinguir en listas,
 * filtros y exportaciones.
 */

/** Compañía del catálogo del holding (`GET /catalog/companies`). `country` es el nombre en español. */
export interface CatalogCompany {
	id: string;
	legal_name: string | null;
	country: string | null;
	country_code: string | null;
}

/**
 * Compañías de un holding con el nombre del país desde el catálogo `countries` (`companies.country` es texto libre y tiene variantes:
 * "Peru"/"Perú"); si la compañía no tiene `country_code`, queda su texto.
 */
export const HOLDING_COMPANIES_SQL = `SELECT c.id::text AS id, c.legal_name, COALESCE(k.name_es, NULLIF(BTRIM(c.country), '')) AS country, c.country_code
	FROM companies c
	LEFT JOIN countries k ON k.code = c.country_code
	WHERE c.holding_id = $1
	ORDER BY c.legal_name NULLS LAST, c.created_at`;

type Row = Record<string, unknown>;

const text = (value: unknown): string | null => {
	const trimmed = value === null || value === undefined ? '' : String(value).trim();

	return trimmed || null;
};

export const mapCatalogCompany = (row: Row): CatalogCompany => ({
	id: String(row.id),
	legal_name: text(row.legal_name),
	country: text(row.country),
	country_code: text(row.country_code),
});

/** Clave de comparación: sin mayúsculas ni espacios repetidos ("SimpliRoute  S.A.S" = "simpliroute s.a.s"). */
const nameKey = (name: string | null | undefined) => (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

type LabelInput = Pick<CatalogCompany, 'legal_name' | 'country'> & { id?: string | null };

/** "Razón social (País)" si el nombre se repite en `allCompanies`; si no, o si no tiene país, solo la razón social. */
export function companyLabel(company: LabelInput, allCompanies: ReadonlyArray<LabelInput>): string {
	const name = company.legal_name?.trim() ?? '';
	const key = nameKey(name);

	if (!key || !company.country) return name;
	const repeated = allCompanies.filter((other) => nameKey(other.legal_name) === key).length > 1;

	return repeated ? `${name} (${company.country})` : name;
}

/**
 * Etiqueta por id para filas que ya traen `company_id` y `company_name`: una compañía que no está en la lista (o sin id) conserva el
 * nombre de la fila.
 */
export function companyLabeler(
	allCompanies: ReadonlyArray<CatalogCompany>
): (id: string | null | undefined, fallback?: string | null) => string | null {
	const labels = new Map(allCompanies.map((company) => [company.id, companyLabel(company, allCompanies)]));

	return (id, fallback = null) => (id && labels.get(id)) || fallback;
}
