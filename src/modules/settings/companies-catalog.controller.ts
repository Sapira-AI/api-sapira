import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';

import { SupabaseAuthGuard } from '@/auth/strategies/supabase-auth.guard';
import { HOLDING_COMPANIES_SQL, mapCatalogCompany } from '@/core/utils/company-label';
import { HoldingId } from '@/decorators/holding-id.decorator';
import { HoldingScopeGuard } from '@/guards/holding-scope.guard';

import type { Row } from './settings-common';

/**
 * Compañías del holding activo para **nombrar** una compañía en cualquier pantalla (`companyLabel` del front: razón social y, si se
 * repite en el holding, el país entre paréntesis). Solo lectura y solo lo necesario para la etiqueta: id, razón social y país. Exige
 * sesión y pertenecer al holding (`HoldingScopeGuard`), **sin permiso de módulo**: el nombre de la compañía ya se ve en Contratos,
 * Facturación, Ingresos y Métricas, y `GET /settings/companies` (con RUT, cuentas y configuración) sigue pidiendo `VIEW_CONFIGURACION`.
 */
@ApiTags('Catálogos')
@Controller('catalog')
@UseGuards(SupabaseAuthGuard, HoldingScopeGuard)
@ApiBearerAuth()
@ApiHeader({ name: 'x-holding-id', description: 'ID del holding activo', required: true })
export class CompaniesCatalogController {
	constructor(private readonly dataSource: DataSource) {}

	@Get('companies')
	@ApiOperation({ summary: 'Compañías del holding activo: id, razón social y país (nombre en español y código ISO)' })
	async list(@HoldingId() holdingId: string) {
		const rows = (await this.dataSource.query(HOLDING_COMPANIES_SQL, [holdingId])) as Row[];

		return rows.map(mapCatalogCompany);
	}
}
