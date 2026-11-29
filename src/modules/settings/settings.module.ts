import { Module } from '@nestjs/common';

import { AuthAccountsModule } from '@/auth/accounts/auth-accounts.module';
import { PostgreSQLDatabaseModule } from '@/databases/postgresql/database.module';
import { EmailsModule } from '@/modules/emails/emails.module';
import { FacturaModule } from '@/modules/factura/factura.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';

import { AccountingPeriodsService } from './accounting-periods.service';
import { CompaniesCatalogController } from './companies-catalog.controller';
import { CompanyLegalDocumentsService } from './company-legal-documents.service';
import { CountriesController } from './countries.controller';
import { SettingsAccessController } from './settings-access.controller';
import { SettingsCatalogsController } from './settings-catalogs.controller';
import { SettingsCatalogsService } from './settings-catalogs.service';
import { SettingsCommunicationsController } from './settings-communications.controller';
import { SettingsCommunicationsService } from './settings-communications.service';
import { SettingsCompaniesController } from './settings-companies.controller';
import { SettingsCompaniesService } from './settings-companies.service';
import { SettingsCustomFieldsController } from './settings-custom-fields.controller';
import { SettingsCustomFieldsService } from './settings-custom-fields.service';
import { SettingsHoldingController } from './settings-holding.controller';
import { SettingsHoldingService } from './settings-holding.service';
import { SettingsInboundDomainService } from './settings-inbound-domain.service';
import { SettingsRolesService } from './settings-roles.service';
import { SettingsStorageService } from './settings-storage.service';
import { SettingsTaxDocumentsController } from './settings-tax-documents.controller';
import { SettingsTaxDocumentsService } from './settings-tax-documents.service';
import { SettingsUserAccessService } from './settings-user-access.service';
import { SettingsUsersService } from './settings-users.service';

/**
 * Configuración v2 (`docs/v2-rediseno/spec-configuracion-v2.md`, contrato en `contrato-api-configuracion.md`): Holding 360, catálogos,
 * campos personalizados, Compañía 360 (cuentas, bancos, documentos, cierre de períodos), usuarios y roles, y el catálogo global de
 * países; ronda 3: documentos tributarios por compañía y comunicaciones (dominios y remitentes, `EmailsModule`). Todo controlador con `HoldingScopeGuard` + `RequirePermissionGuard` (salvo países, global, y `GET /catalog/companies`, que solo exige pertenecer al holding). Los guards vienen de
 * `GuardsModule` (global); `NotificationsModule` aporta las suscripciones de alertas por rol.
 */
@Module({
	imports: [PostgreSQLDatabaseModule, NotificationsModule, EmailsModule, AuthAccountsModule, FacturaModule],
	controllers: [
		SettingsHoldingController,
		SettingsCatalogsController,
		SettingsCustomFieldsController,
		SettingsCompaniesController,
		SettingsAccessController,
		SettingsTaxDocumentsController,
		SettingsCommunicationsController,
		CountriesController,
		CompaniesCatalogController,
	],
	providers: [
		SettingsStorageService,
		SettingsHoldingService,
		SettingsCatalogsService,
		SettingsCustomFieldsService,
		SettingsCompaniesService,
		CompanyLegalDocumentsService,
		AccountingPeriodsService,
		SettingsUsersService,
		SettingsUserAccessService,
		SettingsRolesService,
		SettingsTaxDocumentsService,
		SettingsCommunicationsService,
		SettingsInboundDomainService,
	],
})
export class SettingsModule {}
