import { adjustmentCondition, adjustmentLateral, adjustmentOfRow } from './contract-list-adjustments';

const flat = (sql: string) => sql.replace(/\s+/g, ' ');

describe('reajustes en la lista de contratos (filtro y columna, Domi 15-12)', () => {
	describe('adjustmentCondition', () => {
		it('solo cuentan los cambios programados por porcentaje o por índice del contrato', () => {
			const sql = flat(adjustmentCondition('applied'));

			expect(sql).toContain(`FROM contract_scheduled_changes aj`);
			expect(sql).toContain(`WHERE aj.contract_id = c.id AND aj.kind IN ('percent_uplift', 'index')`);
			expect(sql).not.toMatch(/quantity|new_unit_price/);
		});

		it('aplicado sin período: tiene alguno aplicado; un cancelado (revertido) u omitido no cuenta', () => {
			const sql = flat(adjustmentCondition('applied'));

			expect(sql.startsWith('EXISTS (')).toBe(true);
			expect(sql).toContain(`(aj.status = 'applied' AND (TRUE OR TRUE))`);
			expect(sql).not.toMatch(/'cancelled'|'skipped'|'scheduled'/);
		});

		it('aplicado con período: cuenta por la fecha programada o por la fecha desde la que rige (caso CTR-2026-407: programado dic-2026, rige dic-2027)', () => {
			const sql = flat(adjustmentCondition('applied', { from: 3, to: 4 }));

			// Fecha programada.
			expect(sql).toContain(`aj.effective_date >= $3::date AND aj.effective_date <= $4::date`);
			// Desde cuándo rige: "en la renovación" = inicio del ítem que renovó; el resto = fecha del evento que lo aplicó.
			expect(sql).toContain(
				`(CASE WHEN aj.trigger = 'on_renewal' THEN COALESCE(ajn.start_date, aje.effective_date) ELSE COALESCE(aje.effective_date, aj.effective_date) END) >= $3::date`
			);
			expect(sql).toContain(`LEFT JOIN contract_items ajn ON ajn.id = aji.renewed_by_item_id`);
			expect(sql).toContain(`LEFT JOIN contract_lifecycle_events aje ON aje.id = aj.applied_event_id`);
		});

		it('programado con período: su fecha; "en la renovación", el día siguiente al fin del producto o del contrato', () => {
			const sql = flat(adjustmentCondition('scheduled', { from: 3, to: 4 }));

			expect(sql).toContain(`aj.status = 'scheduled'`);
			expect(sql).toContain(
				`COALESCE(aj.next_effective_date, aj.effective_date, CASE WHEN aj.trigger = 'on_renewal' THEN COALESCE(aji.end_date, nx.next_item_end_date, c.contract_end_date) + 1 END) >= $3::date`
			);
			expect(sql).not.toContain(`aj.status = 'applied'`);
		});

		it('programado "cada N meses": cuenta si alguna de sus próximas ocurrencias cae en el período (sirve para el año siguiente)', () => {
			const sql = flat(adjustmentCondition('scheduled', { from: 3, to: 4 }));

			expect(sql).toContain(`aj.trigger = 'every_n_months' AND aj.next_effective_date IS NOT NULL AND aj.interval_months > 0`);
			expect(sql).toContain(
				`generate_series(aj.next_effective_date::timestamp, $4::date::timestamp, make_interval(months => aj.interval_months::int)) AS occ(d) WHERE occ.d >= $3::date`
			);
			// Sin "hasta", un cambio periódico siempre tiene una ocurrencia más adelante.
			expect(flat(adjustmentCondition('scheduled', { from: 3 }))).toContain(`aj.interval_months > 0 AND TRUE`);
		});

		it('sin reajuste: no tiene ninguno, ni aplicado ni programado, en el período', () => {
			const sql = flat(adjustmentCondition('none', { from: 3, to: 4 }));

			expect(sql.startsWith('NOT EXISTS (')).toBe(true);
			expect(sql).toContain(`aj.status = 'applied'`);
			expect(sql).toContain(`aj.status = 'scheduled'`);
		});

		it('período abierto por un lado: solo compara el extremo que llega', () => {
			const from = flat(adjustmentCondition('applied', { from: 3 }));
			const to = flat(adjustmentCondition('applied', { to: 3 }));

			expect(from).toContain(`aj.effective_date >= $3::date OR`);
			expect(from).not.toContain('<= $');
			expect(to).toContain(`aj.effective_date <= $3::date OR`);
			expect(to).not.toContain('>= $');
		});
	});

	describe('adjustmentLateral', () => {
		it('sin filtro: el más reciente por fecha entre aplicados y programados, con cuántos hay', () => {
			const sql = flat(adjustmentLateral());

			expect(sql.startsWith('LEFT JOIN LATERAL (')).toBe(true);
			expect(sql.endsWith(') adj ON true')).toBe(true);
			expect(sql).toContain(`aj.status = 'applied'`);
			expect(sql).toContain(`aj.status = 'scheduled'`);
			expect(sql).toContain(`COALESCE(aj.applied_value, aj.value) AS value`);
			expect(sql).toContain(`COUNT(*) OVER () AS adjustments_count`);
			expect(sql).toContain(`ORDER BY adjustment_date DESC NULLS LAST, aj.created_at DESC LIMIT 1`);
			expect(sql).not.toContain('$');
		});

		it('con filtro: muestra el que calza con el estado y el período elegidos', () => {
			const sql = flat(adjustmentLateral('applied', { from: 3, to: 4 }));

			expect(sql).toContain(`aj.status = 'applied'`);
			expect(sql).not.toContain(`aj.status = 'scheduled' AND`);
			expect(sql).toContain('$3::date');
			expect(sql).toContain('$4::date');
		});

		it('la fecha es desde cuándo rige (aplicado) o cuándo se espera (programado)', () => {
			expect(flat(adjustmentLateral())).toMatch(
				/\(CASE WHEN aj\.status = 'applied' THEN \(CASE WHEN aj\.trigger = 'on_renewal'.+ELSE COALESCE\(aj\.next_effective_date/
			);
		});
	});

	describe('adjustmentOfRow', () => {
		it('arma el reajuste de la fila (caso S06975: dos reajustes aplicados, el último rige desde 13-01-2027)', () => {
			expect(
				adjustmentOfRow({
					adjustment_status: 'applied',
					adjustment_kind: 'percent_uplift',
					adjustment_trigger: 'on_date',
					adjustment_index_code: null,
					adjustment_value: '15.000000',
					adjustment_date: '2027-01-13',
					adjustments_count: '2',
				})
			).toEqual({ status: 'applied', kind: 'percent_uplift', trigger: 'on_date', index_code: null, value: 15, date: '2027-01-13', count: 2 });
		});

		it('por índice y programado "en la renovación"', () => {
			expect(
				adjustmentOfRow({
					adjustment_status: 'scheduled',
					adjustment_kind: 'index',
					adjustment_trigger: 'on_renewal',
					adjustment_index_code: 'CL_IPC',
					adjustment_value: '0',
					adjustment_date: '2027-12-01',
					adjustments_count: 1,
				})
			).toEqual({ status: 'scheduled', kind: 'index', trigger: 'on_renewal', index_code: 'CL_IPC', value: 0, date: '2027-12-01', count: 1 });
		});

		it('sin reajuste: null', () => {
			expect(adjustmentOfRow({ adjustment_status: null })).toBeNull();
			expect(adjustmentOfRow({})).toBeNull();
		});
	});
});
