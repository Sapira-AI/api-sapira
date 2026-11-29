jest.mock('uuid', () => ({ v4: () => 'test-uuid' }));

import { companyLabeler } from '@/core/utils/company-label';

import { INVOICE_HEADER } from './billing-export';
import { BillingExportService } from './billing-export.service';

import type { BillingReadService } from './billing-read.service';

const COMPANIES = [
	{ id: 'co-ar', legal_name: 'SimpliRoute S.A.S', country: 'Argentina', country_code: 'AR' },
	{ id: 'co-uy', legal_name: 'SimpliRoute S.A.S', country: 'Uruguay', country_code: 'UY' },
	{ id: 'co-cl', legal_name: 'SimpliRoute SpA', country: 'Chile', country_code: 'CL' },
];

const invoice = (id: string, companyId: string | null, companyName: string | null) => ({
	id,
	invoice_number: `F-${id}`,
	company_id: companyId,
	company_name: companyName,
	related_invoice_number: null,
});

describe('BillingExportService · columna Compañía', () => {
	it('distingue por país las compañías con la misma razón social y deja igual las de nombre único', async () => {
		const rows = [
			invoice('1', 'co-ar', 'SimpliRoute S.A.S'),
			invoice('2', 'co-uy', 'SimpliRoute S.A.S'),
			invoice('3', 'co-cl', 'SimpliRoute SpA'),
			invoice('4', null, null),
		];
		const read = {
			companyLabels: jest.fn(async () => companyLabeler(COMPANIES)),
			exportBatches: jest.fn(async (_holding: string, _query: unknown, onBatch: (batch: unknown[]) => Promise<void>) => {
				await onBatch(rows);

				return rows.length;
			}),
			exportLines: jest.fn(),
		};
		const service = new BillingExportService(read as unknown as BillingReadService);
		const { zip, rows: count } = await service.workbook('holding-1', {} as never);
		const sheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string');

		expect(INVOICE_HEADER).toContain('Compañía');
		expect(count).toBe(4);
		expect(read.companyLabels).toHaveBeenCalledWith('holding-1');
		expect(sheet).toContain('SimpliRoute S.A.S (Argentina)');
		expect(sheet).toContain('SimpliRoute S.A.S (Uruguay)');
		expect(sheet).toContain('>SimpliRoute SpA<');
		expect(sheet).not.toContain('SimpliRoute SpA (');
		expect(read.exportLines).not.toHaveBeenCalled();
	});
});
