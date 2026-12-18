import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Response } from 'express';
import { v4 as uuid } from 'uuid';

import { RequestWithUser } from '@/core/interfaces/request-with-user.interface';
import { fieldErrorsOf } from '@/core/utils/validation-errors';
import { AppLoggerService } from '@/logger/app-logger.service';
import { TelemetryService } from '@/telemetry/telemetry.service';

/** Claves que la respuesta arma por su cuenta: el cuerpo de la excepción no las pisa (`error` y `statusCode` son las de Nest por defecto). */
const RESERVED_KEYS = new Set(['message', 'errors', 'error', 'statusCode', 'success', 'code']);

/**
 * Código estable y datos de un error armado por el código de la API: `new ConflictException({ message, code, ...datos })`.
 * Nest guarda ese objeto en `getResponse()`, no en la excepción; antes se perdía y al cliente solo le llegaba el mensaje con
 * `INTERNAL_ERROR` (soporte 16-12: el 409 `consumption_period_issued` llegaba sin `invoice` ni `options`, y `period_out_of_item`
 * sin `periods`). Un error que no es `HttpException` (500 interno) no entrega nada: no se expone ningún detalle interno.
 */
export function httpErrorBody(exception: unknown): { code: string | null; extra: Record<string, unknown> } {
	if (!(exception instanceof HttpException)) return { code: null, extra: {} };
	const body: unknown = exception.getResponse();
	// `Object.assign(new ConflictException(...), { code })`: el código copiado a la excepción (forma anterior) sigue valiendo.
	const own = (exception as { code?: unknown }).code;
	const ownCode = typeof own === 'string' && own ? own : null;

	if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: ownCode, extra: {} };
	const record = body as Record<string, unknown>;
	const code = typeof record.code === 'string' && record.code ? record.code : ownCode;

	return { code, extra: Object.fromEntries(Object.entries(record).filter(([key]) => !RESERVED_KEYS.has(key))) };
}

@Injectable()
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
	constructor(
		private readonly logger: AppLoggerService,
		private readonly telemetry: TelemetryService
	) {}

	catch(exception: any, host: ArgumentsHost) {
		const ctx = host.switchToHttp();
		const response = ctx.getResponse<Response>();
		const request = ctx.getRequest<RequestWithUser>();
		const timestamp = new Date();

		// Extraer información del usuario
		const userId = request.user?.id || request.user?.sub || 'anonymous';
		const correlationId = request.headers['x-correlation-id'] || uuid();

		// Determinar el tipo de error y código HTTP
		const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

		// Registrar error usando el método error del logger
		this.logger.error(exception.message || 'Error interno del servidor', userId, exception.stack, 'GlobalExceptionFilter');

		// Registrar excepción con más contexto (sin Application Insights)
		if (this.telemetry) {
			this.telemetry.trackException(exception, userId, {
				correlationId,
				path: request.url,
				method: request.method,
				statusCode: status,
				timestamp: timestamp.toISOString(),
			});
		}

		const message = this.getClientMessage(exception);
		const errors = fieldErrorsOf(exception);
		const { code, extra } = httpErrorBody(exception);

		// Respuesta consistente. `message` y `errors[{ field, message }]` también en la raíz: es el contrato que la BFF
		// de front-sapira espera (`message` estable + errores por campo); `error.message` se mantiene para los demás.
		// `code` y los datos del error (`invoice`, `options`, `periods`, `blockers`, `preview`…) también van en la raíz: ahí los
		// lee el front. Los datos van primero para que nunca pisen las claves propias de la respuesta.
		response.status(status).json({
			...extra,
			success: false,
			message,
			...(errors ? { errors } : {}),
			...(code ? { code } : {}),
			error: {
				message,
				...(errors ? { errors } : {}),
				code: code || exception.code || 'INTERNAL_ERROR',
				correlationId,
				timestamp: timestamp.toISOString(),
				details:
					process.env.NODE_ENV === 'development'
						? {
								path: request.url,
								method: request.method,
								userId,
								stack: exception.stack,
							}
						: undefined,
			},
		});
	}

	private getClientMessage(exception: any): string {
		// Si es un error HTTP de NestJS, usar su mensaje
		if (exception instanceof HttpException) {
			return exception.message;
		}

		// En producción, no exponer detalles internos
		if (process.env.NODE_ENV === 'production') {
			return 'Ha ocurrido un error interno. Por favor, contacte al soporte técnico.';
		}

		// En desarrollo, mostrar el mensaje real
		return exception.message || 'Error interno del servidor';
	}
}
