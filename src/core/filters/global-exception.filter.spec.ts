// uuid es un módulo ESM que jest no transforma; el filtro solo lo usa para el id de correlación.
jest.mock('uuid', () => ({ v4: () => 'test-uuid' }));

import { type ArgumentsHost, BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import type { AppLoggerService } from '@/logger/app-logger.service';
import { conflict } from '@/modules/clients/client-directory.service';
import { type ConsumptionPeriodLine, issuedConflict, outOfItemConflict } from '@/modules/contracts/consumption';
import type { TelemetryService } from '@/telemetry/telemetry.service';

import { GlobalExceptionFilter, httpErrorBody } from './global-exception.filter';

/** Corre el filtro con una excepción real y devuelve el estado y el cuerpo que recibiría el cliente. */
function respond(exception: unknown) {
	const json = jest.fn();
	const status = jest.fn().mockReturnValue({ json });
	const host = {
		switchToHttp: () => ({
			getResponse: () => ({ status }),
			getRequest: () => ({
				headers: { 'x-correlation-id': 'corr-1' },
				url: '/contracts/x/consumption/preview',
				method: 'POST',
				user: { id: 'u-1' },
			}),
		}),
	} as unknown as ArgumentsHost;
	const logger = { error: jest.fn() } as unknown as AppLoggerService;
	const telemetry = { trackException: jest.fn() } as unknown as TelemetryService;

	new GlobalExceptionFilter(logger, telemetry).catch(exception, host);

	return { status: status.mock.calls[0][0] as number, body: json.mock.calls[0][0] as Record<string, unknown> & { error: Record<string, unknown> } };
}

/** La línea emitida del caso real: CTR-2026-167-SSTT, nov-2026, factura FAC 028601 ya enviada. */
const issuedLine = {
	invoice_id: '24690c9d-4684-4cba-8d91-9537ff946e28',
	invoice_number: 'FAC 028601',
	status: 'Enviada',
	issue_date: '2026-11-26',
	contract_currency: 'CLF',
} as unknown as ConsumptionPeriodLine;

describe('GlobalExceptionFilter · código y datos de un error armado por la API', () => {
	it('caso real (soporte 16-12): el 409 de consumo con la factura emitida llega con su código, la factura y las dos salidas', () => {
		const { status, body } = respond(
			issuedConflict(issuedLine, { already_invoiced: 9.92, already_quantity: 19840, difference: 11.124, quantity_difference: 22248 })
		);

		expect(status).toBe(409);
		expect(body.success).toBe(false);
		expect(body.message).toBe('La factura FAC 028601 del período ya fue emitida: anula y reemite, o registra el consumo adicional');
		// En la raíz, donde lo lee el front; antes solo llegaba el mensaje con `INTERNAL_ERROR`.
		expect(body.code).toBe('consumption_period_issued');
		expect(body.error.code).toBe('consumption_period_issued');
		expect(body.invoice).toEqual({ id: issuedLine.invoice_id, invoice_number: 'FAC 028601', status: 'Enviada', issue_date: '2026-11-26' });
		expect((body.options as Array<{ apply_as: string }>).map((option) => option.apply_as)).toEqual(['additional', 'reissue']);
		expect(body).toMatchObject({ additional_amount: 11.124, additional_allowed: true, additional_reason: null });
		expect(body.issued_invoice).toMatchObject({ invoice_number: 'FAC 028601' });
	});

	it('el 409 de período fuera del ítem llega con los períodos que se pueden elegir', () => {
		const { status, body } = respond(outOfItemConflict('2026-11-15', ['2026-10-01', '2026-11-01']));

		expect(status).toBe(409);
		expect(body.code).toBe('period_out_of_item');
		expect(body.periods).toEqual(['2026-10-01', '2026-11-01']);
	});

	it('los datos del error no pisan las claves propias de la respuesta ni llevan las de Nest por defecto', () => {
		const { body } = respond(
			new ConflictException({
				message: 'Bloqueado',
				code: 'blocked',
				success: true,
				statusCode: 200,
				error: 'texto interno',
				blockers: [{ code: 'x', message: 'y' }],
			})
		);

		expect(body.success).toBe(false);
		expect(body.message).toBe('Bloqueado');
		expect(body).not.toHaveProperty('statusCode');
		expect(body.error).toMatchObject({ message: 'Bloqueado', code: 'blocked' });
		expect(body.blockers).toEqual([{ code: 'x', message: 'y' }]);
	});

	it('los errores por campo siguen llegando en `errors`, también junto a un código', () => {
		const { body } = respond(
			new BadRequestException({
				message: 'Revisa los campos',
				code: 'invalid',
				errors: [{ field: 'quantity', message: 'Debe ser mayor que 0' }],
			})
		);

		expect(body.code).toBe('invalid');
		expect(body.errors).toEqual([{ field: 'quantity', message: 'Debe ser mayor que 0' }]);
		expect(body.error.errors).toEqual([{ field: 'quantity', message: 'Debe ser mayor que 0' }]);
	});

	it('un error con código copiado a la excepción (forma anterior) y uno 503 armado por la API también lo entregan', () => {
		expect(respond(conflict('duplicate_tax_id', 'Ya existe', { existing: { id: 'e-1' } })).body).toMatchObject({
			code: 'duplicate_tax_id',
			existing: { id: 'e-1' },
		});

		const { status, body } = respond(
			new ServiceUnavailableException({
				message: 'El ERP no responde',
				code: 'erp_unavailable',
				blockers: [{ code: 'erp_unavailable', message: 'El ERP no responde' }],
			})
		);

		expect(status).toBe(503);
		expect(body).toMatchObject({ code: 'erp_unavailable', blockers: [{ code: 'erp_unavailable' }] });
	});

	it('un error de Nest con solo texto queda como antes: mensaje, sin código en la raíz', () => {
		const { status, body } = respond(new NotFoundException('Contrato no encontrado'));

		expect(status).toBe(404);
		expect(body.message).toBe('Contrato no encontrado');
		expect(body).not.toHaveProperty('code');
		expect(body.error.code).toBe('INTERNAL_ERROR');
		expect(Object.keys(body).sort()).toEqual(['error', 'message', 'success']);
	});

	it('un error interno (no HttpException) no entrega nada de su contenido en la raíz', () => {
		const interno = Object.assign(new Error('duplicate key value violates unique constraint "x"'), {
			detail: 'Key (tax_id)=(76.123.456-7) already exists',
			query: 'INSERT INTO …',
		});
		const { status, body } = respond(interno);

		expect(status).toBe(500);
		expect(Object.keys(body).sort()).toEqual(['error', 'message', 'success']);
		expect(JSON.stringify(body)).not.toContain('76.123.456-7');
		expect(JSON.stringify(body)).not.toContain('INSERT INTO');
		expect(httpErrorBody(interno)).toEqual({ code: null, extra: {} });
	});
});
