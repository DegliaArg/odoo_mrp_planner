# Copyright (C) 2024 - MRP Planner
# License LGPL-3.0 or later (https://www.gnu.org/licenses/lgpl).
"""
Módulo: mrp_planner_dashboard_management.py
Modelo: extensión de mrp.planner.dashboard

Backend del panel de Gerencia (Resumen diario): consolida en una sola
consulta los indicadores que el CEO recibe a diario por mail, calculados en
vivo para el mes seleccionado (por defecto, el mes en curso):

- Demanda del mes por categoría de producto (líneas de venta confirmadas).
- Facturado del mes: piezas y monto, total y por categoría (facturas de cliente).
- Despachos del mes: piezas de transferencias validadas (estado Hecho).
- Embalajes: demanda (product_uom_qty) de los movimientos en estado Asignado
  cuya fecha programada cae en el mes seleccionado (nivel stock.move).
- Picking: piezas (quantity_product_uom) a nivel línea de operación
  (stock.move.line), espejo del reporte nativo Historial de movimientos.
- Producido del mes por categoría de producto (OFs según la config de estados
  y modo de fecha de la Comparativa Producido vs. Programado).
- Tasa de servicio del mes: entregado ÷ demanda, pero el denominador suma SOLO
  los pedidos TRABAJADOS en el período (los que tuvieron al menos una entrega en
  el período). Distinta de la "Tasa de cumplimiento" de Ventas, que toma toda la
  demanda. Indicador de ratio, sin variación diaria.

Variación diaria: en los 4 indicadores acumulables (demanda, facturado,
despachos, producido) se devuelve además lo aportado hoy y ayer para mostrar
"Hoy: +X" con flecha ▲▼. Es reconstruible en vivo (misma consulta acotada al
día), no requiere guardar snapshots. Solo tiene sentido si el mes seleccionado
es el mes en curso.

Los tipos de operación de despachos/embalajes/picking son configurables
(mrp_reschedule_config_management) porque son IDs propios de cada base.

Relacionado con:
- mrp.planner.dashboard: modelo base que este mixin extiende vía _inherit.
- mrp_reschedule_config_management: campos management_*_picking_type_ids.
- sale.order.line / account.move.line / stock.picking / mrp.production: fuentes.
"""
import base64
import logging
from collections import defaultdict
from datetime import datetime, time

import pytz
from dateutil.relativedelta import relativedelta

from odoo import models, api, fields, _
from odoo.addons.odoo_mrp_planner.models.mrp_planner_helpers import no_subcontract_domain

_logger = logging.getLogger(__name__)

# Grupos aceptados por el guard de los métodos RPC de Gerencia.
_GRP_READ = 'odoo_mrp_planner.group_management_read'
_GRP_ADMIN = 'odoo_mrp_planner.group_management'

# Nombres abreviados de mes en español (índice = month - 1), para etiquetar el
# desglose mensual del despacho por fecha de la orden de venta.
_MGMT_MONTHS_ES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun',
                   'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']


class MrpPlannerDashboardManagement(models.TransientModel):
    _inherit = 'mrp.planner.dashboard'

    # ── Apertura / refresco ──────────────────────────────────────────────────

    @api.model
    def action_open_gerencia(self):
        """Abre el panel de Gerencia (Resumen diario)."""
        rec = self.create({})
        return {
            'type': 'ir.actions.act_window',
            'name': _('Resumen diario'),
            'res_model': 'mrp.planner.dashboard',
            'res_id': rec.id,
            'view_mode': 'form',
            'view_id': self.env.ref('odoo_mrp_planner.mrp_gerencia_dashboard_form').id,
            'target': 'main',
            'flags': {'withControlPanel': False},
        }

    def action_refresh_gerencia(self):
        """Reabre el panel de Gerencia (el cálculo es en vivo: recargar equivale
        a recalcular todo con datos actuales)."""
        self._ensure_planner_group(_GRP_READ, _GRP_ADMIN)
        return self.env['mrp.planner.dashboard'].action_open_gerencia()

    # ── Helpers de fecha ─────────────────────────────────────────────────────

    @staticmethod
    def _mgmt_month_range(month):
        """(first_date, last_date) del mes 'YYYY-MM' como objetos date."""
        y, m = int(month[:4]), int(month[5:7])
        first = fields.Date.to_date('%04d-%02d-01' % (y, m))
        last = first + relativedelta(months=1) - relativedelta(days=1)
        return first, last

    @staticmethod
    def _mgmt_day_bounds(d):
        """('YYYY-MM-DD 00:00:00', 'YYYY-MM-DD 23:59:59') de un date."""
        s = fields.Date.to_string(d)
        return s + ' 00:00:00', s + ' 23:59:59'

    def _mgmt_month_bounds_utc(self, first, last):
        """Cotas UTC naïve del mes [first, last] según la zona horaria del usuario.

        Los datetime de Odoo se guardan en UTC, pero el "mes" que ve el usuario
        es en su huso local. Para que un filtro por ``stock.move.date`` coincida
        con el que aplica el reporte nativo de inventario (que ajusta por TZ),
        hay que convertir medianoche local → UTC. Devuelve cotas inclusivas
        'YYYY-MM-DD HH:MM:SS' listas para usar con >= y <=.
        """
        tz = pytz.timezone(self.env.user.tz or 'UTC')
        start_local = tz.localize(datetime.combine(first, time.min))
        # Medianoche del día siguiente al último, menos 1 s ⇒ cota superior
        # inclusiva (p. ej. '…-11-01 02:59:59' para octubre en UTC-3).
        end_local = tz.localize(datetime.combine(
            last + relativedelta(days=1), time.min))
        start_utc = start_local.astimezone(pytz.utc).replace(tzinfo=None)
        end_utc = (end_local.astimezone(pytz.utc).replace(tzinfo=None)
                   - relativedelta(seconds=1))
        return (fields.Datetime.to_string(start_utc),
                fields.Datetime.to_string(end_utc))

    # ── Agregación por categoría ─────────────────────────────────────────────

    def _mgmt_agg_by_categ(self, qty_pairs, amt_pairs=None):
        """Agrega (product_id, valor) por categoría de producto.

        :param qty_pairs: list[(product_id, qty)]
        :param amt_pairs: list[(product_id, amount)] opcional (facturado).
        :returns: dict con 'rows' (ordenadas desc por monto o cantidad),
                  'total_qty' y, si hay amt_pairs, 'total_amount'.
        """
        prod_ids = {pid for pid, _v in qty_pairs}
        if amt_pairs:
            prod_ids |= {pid for pid, _v in amt_pairs}
        prods = self.env['product.product'].sudo().browse(list(prod_ids))
        categ_of = {}
        for p in prods:
            categ_of[p.id] = (p.categ_id.id or 0,
                              p.categ_id.display_name or _('Sin familia'))

        qty = defaultdict(float)
        amt = defaultdict(float)
        names = {}
        for pid, v in qty_pairs:
            cid, cname = categ_of.get(pid, (0, _('Sin familia')))
            qty[cid] += v
            names[cid] = cname
        for pid, v in (amt_pairs or []):
            cid, cname = categ_of.get(pid, (0, _('Sin familia')))
            amt[cid] += v
            names[cid] = cname

        rows = []
        for cid in names:
            row = {'categ_id': cid, 'name': names[cid], 'qty': round(qty[cid], 2)}
            if amt_pairs is not None:
                row['amount'] = round(amt[cid], 2)
            rows.append(row)
        rows.sort(key=lambda r: r.get('amount', r['qty']), reverse=True)
        res = {'rows': rows, 'total_qty': round(sum(qty.values()), 2)}
        if amt_pairs is not None:
            res['total_amount'] = round(sum(amt.values()), 2)
        return res

    # ── Demanda (ventas confirmadas) ─────────────────────────────────────────

    def _mgmt_demand_qty(self, dt_from, dt_to, company, allowed_ids):
        """Σ cantidad ordenada (líneas de venta confirmadas) en el rango."""
        dom = [
            ('order_id.state', 'in', ['sale', 'done']),
            ('order_id.date_order', '>=', dt_from),
            ('order_id.date_order', '<=', dt_to),
            ('product_id', '!=', False),
            # Alinea la demanda con el panel de Ventas: solo productos vendibles.
            ('product_id.sale_ok', '=', True),
            ('company_id', 'in', company.ids),
        ]
        if allowed_ids is not None:
            dom.append(('order_id.warehouse_id', 'in', allowed_ids))
        res = self.env['sale.order.line'].sudo().read_group(dom, ['product_uom_qty:sum'], [])
        return (res[0]['product_uom_qty'] or 0.0) if res else 0.0

    def _mgmt_demand(self, dt_from, dt_to, company, allowed_ids):
        """Demanda del mes por categoría."""
        dom = [
            ('order_id.state', 'in', ['sale', 'done']),
            ('order_id.date_order', '>=', dt_from),
            ('order_id.date_order', '<=', dt_to),
            ('product_id', '!=', False),
            # Alinea la demanda con el panel de Ventas: solo productos vendibles.
            ('product_id.sale_ok', '=', True),
            ('company_id', 'in', company.ids),
        ]
        if allowed_ids is not None:
            dom.append(('order_id.warehouse_id', 'in', allowed_ids))
        groups = self.env['sale.order.line'].sudo().read_group(
            dom, ['product_id', 'product_uom_qty:sum'], ['product_id'])
        pairs = [(g['product_id'][0], g['product_uom_qty'] or 0.0)
                 for g in groups if g['product_id']]
        return self._mgmt_agg_by_categ(pairs)

    # ── Tasa de servicio (entregado de los pedidos del período ÷ pedido) ──────

    def _mgmt_service_rate(self, dt_from, dt_to, company, allowed_ids):
        """Tasa de servicio del mes: de lo pedido en el período, cuánto se
        entregó realmente. Espeja la "Tasa de servicio" del panel de Ventas
        (antes "Tasa de cumplimiento"):

        - Denominador = demanda del período (líneas de venta confirmadas; la
          MISMA base que la card Demanda, para que ambas cierren entre sí).
        - Numerador = entregas de salida validadas (stock.move.line 'done' de
          tipo outgoing) de los pedidos de ese período, sin importar la fecha
          de entrega (puede ser posterior al mes).

        :returns: dict {'ordered', 'delivered', 'rate'} — rate None si no hubo
            pedido en el período.
        """
        ordered = self._mgmt_demand_qty(dt_from, dt_to, company, allowed_ids)
        delivered = 0.0
        so_dom = [
            ('state', 'in', ['sale', 'done']),
            ('date_order', '>=', dt_from),
            ('date_order', '<=', dt_to),
            ('company_id', 'in', company.ids),
        ]
        if allowed_ids is not None:
            so_dom.append(('warehouse_id', 'in', allowed_ids))
        sos = self.env['sale.order'].sudo().search(so_dom)
        if sos:
            res = self.env['stock.move.line'].sudo().read_group([
                ('state', '=', 'done'),
                ('picking_id.picking_type_id.code', '=', 'outgoing'),
                ('picking_id.sale_id', 'in', sos.ids),
                ('product_id.sale_ok', '=', True),
                ('company_id', 'in', company.ids),
            ], ['quantity:sum'], [])
            delivered = (res[0]['quantity'] or 0.0) if res and res[0] else 0.0
        rate = round(delivered / ordered * 100, 1) if ordered > 0 else None
        return {'ordered': round(ordered, 2),
                'delivered': round(delivered, 2), 'rate': rate}

    def _mgmt_service_rate_report(self, dt_from, dt_to, company, allowed_ids):
        """Tasa de servicio del Resumen diario de Gerencia (panel + PDF).

        A diferencia de la Tasa de cumplimiento de Ventas (que toma TODA la demanda),
        acá el denominador suma SOLO los pedidos TRABAJADOS en el período: aquellos de
        los que se entregó al menos una pieza dentro del período (una entrega de salida
        validada con fecha en el período). Los pedidos sin ninguna entrega en el período
        NO suman al denominador.

        - Denominador = demanda (cantidad pedida) de los pedidos trabajados.
        - Numerador   = piezas entregadas de esos pedidos (entregas de salida
          validadas, en cualquier fecha).

        :returns: dict {'ordered', 'delivered', 'rate', 'worked_orders',
            'total_orders'} — rate None si no hay pedidos trabajados.
        """
        empty = {'ordered': 0.0, 'delivered': 0.0, 'rate': None,
                 'worked_orders': 0, 'total_orders': 0, 'worked_so_ids': []}
        so_dom = [
            ('state', 'in', ['sale', 'done']),
            ('date_order', '>=', dt_from),
            ('date_order', '<=', dt_to),
            ('company_id', 'in', company.ids),
        ]
        if allowed_ids is not None:
            so_dom.append(('warehouse_id', 'in', allowed_ids))
        sos = self.env['sale.order'].sudo().search(so_dom)
        if not sos:
            return empty

        # Base de salida (Ajustes de Ventas): define qué cuenta como "salida", igual
        # que en el Análisis de clientes, para que ambos no diverjan.
        #   packing → entregas de salida validadas (embalaje).
        #   invoice → facturas de cliente posteadas (salida física).
        basis = self.env['mrp.reschedule.config'].get_config().customer_exit_basis or 'packing'

        # Pedidos TRABAJADOS: tuvieron ≥1 salida EN el período según la base. El
        # criterio vive en _worked_so_ids para que lo comparta tal cual el panel
        # de Demanda insatisfecha (modo "solo pedidos trabajados") y no diverjan.
        worked_so_ids = self._worked_so_ids(sos, dt_from, dt_to, company, basis=basis)
        if not worked_so_ids:
            return dict(empty, total_orders=len(sos))

        # Denominador: demanda (cantidad pedida) de los pedidos trabajados.
        dem = self.env['sale.order.line'].sudo().read_group([
            ('order_id', 'in', worked_so_ids),
            ('product_id', '!=', False),
            ('product_id.sale_ok', '=', True),
            ('company_id', 'in', company.ids),
        ], ['product_uom_qty:sum'], [])
        ordered = (dem[0]['product_uom_qty'] or 0.0) if dem and dem[0] else 0.0

        # Numerador: lo SALIDO (cualquier fecha) de los pedidos trabajados. Con base
        # factura netea notas de crédito (out_refund), como la card Facturado.
        if basis == 'invoice':
            delivered = self._mgmt_invoiced_qty_for_orders(worked_so_ids, company)
        else:
            deliv = self.env['stock.move.line'].sudo().read_group([
                ('state', '=', 'done'),
                ('picking_id.picking_type_id.code', '=', 'outgoing'),
                ('picking_id.sale_id', 'in', worked_so_ids),
                ('product_id.sale_ok', '=', True),
                ('company_id', 'in', company.ids),
            ], ['quantity:sum'], [])
            delivered = (deliv[0]['quantity'] or 0.0) if deliv and deliv[0] else 0.0

        rate = round(delivered / ordered * 100, 1) if ordered > 0 else None
        return {
            'ordered': round(ordered, 2),
            'delivered': round(delivered, 2),
            'rate': rate,
            'worked_orders': len(worked_so_ids),
            'total_orders': len(sos),
            'worked_so_ids': worked_so_ids,
        }

    def _worked_so_ids(self, sos, dt_from, dt_to, company, basis=None):
        """IDs de los pedidos de ``sos`` TRABAJADOS en el período: los que tuvieron
        ≥1 salida validada dentro del período según la base de salida configurada
        (``customer_exit_basis``).

        Criterio de "trabajado" de la Tasa de servicio del Resumen de Gerencia
        (``_mgmt_service_rate_report``): un indicador MENSUAL de servicio, por eso
        solo cuenta entregas DENTRO del período. No confundir con el modo "solo
        pedidos trabajados" del panel de Demanda insatisfecha
        (``_unmet_worked_so_ids``), que mira el backlog y cuenta entregas de
        cualquier fecha; los criterios divergen a propósito.

        - ``packing``: ≥1 ``stock.move.line`` de salida validada (``state='done'``,
          picking saliente, producto vendible) con ``date`` dentro del período.
        - ``invoice``: ≥1 factura de cliente posteada con ``invoice_date`` dentro
          del período (ver ``_mgmt_orders_invoiced_in_period``).

        :param sos: recordset de ``sale.order`` candidatos (universo del período).
        :param dt_from/dt_to: str 'YYYY-MM-DD HH:MM:SS' (o fecha) — límites del período.
        :param company: recordset de empresas en alcance.
        :param basis: 'packing' | 'invoice' | None (None → lee la config).
        :returns: list[int] de ids de ``sale.order`` trabajados.
        """
        if not sos:
            return []
        if basis is None:
            basis = self.env['mrp.reschedule.config'].get_config().customer_exit_basis or 'packing'
        if basis == 'invoice':
            return self._mgmt_orders_invoiced_in_period(sos, dt_from, dt_to, company)
        worked = self.env['stock.move.line'].sudo().search([
            ('state', '=', 'done'),
            ('picking_id.picking_type_id.code', '=', 'outgoing'),
            ('picking_id.sale_id', 'in', sos.ids),
            ('product_id.sale_ok', '=', True),
            ('company_id', 'in', company.ids),
            ('date', '>=', dt_from), ('date', '<=', dt_to),
        ])
        return list(set(worked.mapped('picking_id.sale_id').ids))

    # ── Base de salida = factura: helpers de la tasa de servicio ──────────────

    def _mgmt_orders_invoiced_in_period(self, sos, dt_from, dt_to, company):
        """IDs de los pedidos de ``sos`` con ≥1 factura de cliente posteada
        (``out_invoice``) cuya ``invoice_date`` cae en el período. Es el
        equivalente, para la base factura, de "pedidos con ≥1 entrega validada en
        el período" de la base embalaje.

        ``dt_from``/``dt_to`` llegan como datetime; ``invoice_date`` es Date, así
        que se compara solo la parte de fecha.
        """
        if not sos:
            return []
        # SIN filtro de empresa en las facturas: la facturación puede correr en una
        # empresa distinta a la del pedido (en Capemi las OV se facturan mayormente
        # desde otra empresa del grupo). El link sale_line_ids.order_id ya acota a los
        # pedidos del período; filtrar por company_id hundía la tasa a ~1/4.
        lines = self.env['account.move.line'].sudo().search_read([
            ('move_id.move_type', '=', 'out_invoice'),
            ('parent_state', '=', 'posted'),
            # Odoo 18: las líneas de producto de factura tienen display_type='product'.
            ('display_type', '=', 'product'),
            ('product_id.sale_ok', '=', True),
            ('sale_line_ids.order_id', 'in', sos.ids),
            ('move_id.invoice_date', '>=', dt_from[:10]),
            ('move_id.invoice_date', '<=', dt_to[:10]),
        ], ['sale_line_ids'])
        if not lines:
            return []
        sol_ids = {sid for l in lines for sid in l['sale_line_ids']}
        so_by_sol = {}
        if sol_ids:
            for s in self.env['sale.order.line'].sudo().browse(list(sol_ids)).read(['id', 'order_id']):
                so_by_sol[s['id']] = s['order_id'][0] if s.get('order_id') else None
        so_set = set(sos.ids)
        worked = {so_by_sol.get(sid) for l in lines for sid in l['sale_line_ids']}
        return [oid for oid in worked if oid in so_set]

    def _mgmt_invoiced_qty_for_orders(self, order_ids, company):
        """Piezas netas facturadas (``out_invoice`` − ``out_refund``, cualquier
        fecha) de ``order_ids``. Netea notas de crédito igual que la card
        Facturado, para que ambas lecturas sean consistentes."""
        if not order_ids:
            return 0.0
        AML = self.env['account.move.line'].sudo()
        # SIN filtro de empresa: ver nota en _mgmt_orders_invoiced_in_period. Las
        # facturas de estos pedidos pueden estar en otra empresa del grupo.
        base = [
            ('parent_state', '=', 'posted'),
            # Odoo 18: las líneas de producto de factura tienen display_type='product'.
            ('display_type', '=', 'product'),
            ('product_id.sale_ok', '=', True),
            ('sale_line_ids.order_id', 'in', list(order_ids)),
        ]
        qty = 0.0
        for mtype, sign in (('out_invoice', 1.0), ('out_refund', -1.0)):
            res = AML.read_group(base + [('move_id.move_type', '=', mtype)], ['quantity:sum'], [])
            qty += sign * ((res[0]['quantity'] or 0.0) if res and res[0] else 0.0)
        return qty

    # ── Facturado (facturas de cliente) ──────────────────────────────────────

    def _mgmt_invoiced_day(self, d_from, d_to, company):
        """(piezas, monto) facturado en el rango de fechas de factura.

        El monto se suma con ``balance`` (moneda de la empresa): a diferencia de
        ``price_subtotal`` —que está en la moneda del documento— ``balance`` ya
        viene convertido al TC de cada factura, por lo que facturas en ARS y en
        USD se consolidan correctamente en un único total en ARS.
        """
        AML = self.env['account.move.line'].sudo()
        base = [
            ('parent_state', '=', 'posted'),
            # En Odoo 18 las líneas de producto de factura tienen display_type
            # 'product'; filtrarlo aísla las ventas (excluye impuestos, COGS,
            # secciones y notas, que si no inflarían piezas/monto).
            ('display_type', '=', 'product'),
            ('product_id', '!=', False),
            ('move_id.invoice_date', '>=', d_from),
            ('move_id.invoice_date', '<=', d_to),
            ('company_id', 'in', company.ids),
        ]
        qty = amt = 0.0
        for mtype, sign in (('out_invoice', 1.0), ('out_refund', -1.0)):
            res = AML.read_group(base + [('move_id.move_type', '=', mtype)],
                                 ['quantity:sum', 'balance:sum'], [])
            if res and res[0]:
                qty += (res[0]['quantity'] or 0.0) * sign
                # out_invoice→crédito (balance −), out_refund→débito (balance +):
                # -balance deja las facturas en + y las notas de crédito en −.
                amt += -(res[0]['balance'] or 0.0)
        return qty, amt

    def _mgmt_invoiced(self, d_from, d_to, company):
        """Facturado del mes: total (piezas + monto) y desglose por categoría.

        No se filtra por depósito: las facturas no tienen depósito.
        Refunds (notas de crédito) restan.
        Monto en ``balance`` (moneda de la empresa): consolida ARS y USD en ARS
        al TC de cada factura (ver _mgmt_invoiced_day).
        """
        AML = self.env['account.move.line'].sudo()
        base = [
            ('parent_state', '=', 'posted'),
            # En Odoo 18 las líneas de producto de factura tienen display_type
            # 'product'; filtrarlo aísla las ventas (excluye impuestos, COGS,
            # secciones y notas, que si no inflarían piezas/monto).
            ('display_type', '=', 'product'),
            ('product_id', '!=', False),
            ('move_id.invoice_date', '>=', d_from),
            ('move_id.invoice_date', '<=', d_to),
            ('company_id', 'in', company.ids),
        ]
        qty_pairs = defaultdict(float)
        amt_pairs = defaultdict(float)
        for mtype, sign in (('out_invoice', 1.0), ('out_refund', -1.0)):
            groups = AML.read_group(base + [('move_id.move_type', '=', mtype)],
                                    ['product_id', 'quantity:sum', 'balance:sum'],
                                    ['product_id'])
            for g in groups:
                if not g['product_id']:
                    continue
                pid = g['product_id'][0]
                qty_pairs[pid] += (g['quantity'] or 0.0) * sign
                # -balance: facturas en +, notas de crédito en −, en moneda empresa.
                amt_pairs[pid] += -(g['balance'] or 0.0)
        return self._mgmt_agg_by_categ(list(qty_pairs.items()), list(amt_pairs.items()))

    # ── Producido (OFs según config de la Comparativa) ───────────────────────

    def _mgmt_operational_config(self):
        """Config de Gerencia OPERATIVA (tipos de operación de despachos/embalajes/
        picking, depósitos y estados del producido).

        En multiempresa esa config puede estar armada en una empresa distinta de la
        reportada (p. ej. la operación/producción vive en una empresa y la facturación
        en otra). El informe muestra TODAS las empresas para lo operativo, así que
        toma la config de la empresa que la tenga cargada. Devuelve la primera config
        con settings operativos; si ninguna, la de la empresa activa."""
        configs = self.env['mrp.reschedule.config'].sudo().search([])
        for cfg in configs:
            if (cfg.management_dispatch_picking_type_ids
                    or cfg.management_packing_picking_type_ids
                    or cfg.management_picking_picking_type_ids
                    or cfg.management_production_warehouse_ids):
                return cfg
        return self.env['mrp.reschedule.config'].get_config()

    def _mgmt_produced_states(self):
        """Estados de OF a incluir en el producido, espejando la Comparativa
        Producido vs. Programado (mrp.reschedule.config). Misma lógica y mismo
        fallback que get_comparison_data para que ambos paneles coincidan."""
        cfg = self.env['mrp.reschedule.config'].get_config()
        states = []
        if cfg:
            if cfg.forecast_mo_state_draft:     states.append('draft')
            if cfg.forecast_mo_state_confirmed: states.append('confirmed')
            if cfg.forecast_mo_state_progress:  states.append('progress')
            if cfg.forecast_mo_state_to_close:  states.append('to_close')
            if cfg.forecast_mo_state_done:      states.append('done')
            # OFs canceladas: qty_produced es 0, suman a Programado y 0 a Producido. Default apagado.
            if cfg.forecast_mo_state_cancel:    states.append('cancel')
        return states or ['confirmed', 'progress', 'to_close']

    def _mgmt_produced_domain(self, dt_from, dt_to, company, allowed_ids, prod_wh_ids):
        """Dominio común de OFs del rango para el indicador de producido.

        Espeja la Comparativa Producido vs. Programado: usa los mismos estados
        configurados (mrp.reschedule.config) y el mismo campo de fecha según
        ``comparison_date_mode`` (fecha de cierre / fecha de inicio). En los
        modos de solapamiento/proporcional se aproxima por fecha de cierre
        (el producido proporcional desde movimientos de stock no se replica en
        el resumen diario). Incluye el filtro de depósito del usuario y el
        configurable."""
        cfg = self.env['mrp.reschedule.config'].get_config()
        mode = (cfg.comparison_date_mode if cfg else None) or 'finish_date'
        date_field = 'date_start' if mode == 'start_date' else 'date_finished'
        dom = ([('state', 'in', self._mgmt_produced_states()),
                (date_field, '>=', dt_from),
                (date_field, '<=', dt_to),
                ('company_id', 'in', company.ids)]
               + no_subcontract_domain(self.env))
        if allowed_ids is not None:
            dom.append(('picking_type_id.warehouse_id', 'in', allowed_ids))
        if prod_wh_ids:
            dom.append(('picking_type_id.warehouse_id', 'in', prod_wh_ids))
        return dom

    def _mgmt_produced_qty(self, dt_from, dt_to, company, allowed_ids, prod_wh_ids=None):
        """Σ cantidad producida (OFs según config de la Comparativa) en el rango."""
        dom = self._mgmt_produced_domain(dt_from, dt_to, company, allowed_ids, prod_wh_ids)
        mos = self.env['mrp.production'].sudo().search(dom)
        return sum(mos.mapped('qty_produced'))

    def _mgmt_produced(self, dt_from, dt_to, company, allowed_ids, prod_wh_ids=None):
        """Producido del mes por familia (categoría de producto)."""
        dom = self._mgmt_produced_domain(dt_from, dt_to, company, allowed_ids, prod_wh_ids)
        mos = self.env['mrp.production'].sudo().search(dom)
        pairs = [(mo.product_id.id, mo.qty_produced or 0.0)
                 for mo in mos if mo.product_id]
        return self._mgmt_agg_by_categ(pairs)

    # ── Movimientos (despachos / embalajes / picking) ────────────────────────

    def _mgmt_agg_by_sale_category(self, pairs):
        """Agrega (product_id, piezas) por categoría de venta (x_sale_category A–E).

        ``x_sale_category`` es company-dependent: vive por empresa en
        ``mrp.product.company.category``. El informe consolida varias empresas y
        corre bajo la empresa de facturación, que puede NO ser aquella donde se
        cargaron las categorías → por eso salían todas "Sin cat. venta". Resolvemos
        leyendo la tabla por empresa directamente, prefiriendo la categoría de la
        empresa activa y, si no tiene, la de cualquier empresa que la tenga.

        :param pairs: list[(product_id, qty)].
        :returns: list[dict] con key, name y qty, ordenada A, B, C, D, E y
            finalmente los sin categoría de venta.
        """
        prod_ids = {pid for pid, _v in pairs}
        prods = self.env['product.product'].sudo().browse(list(prod_ids))
        tmpl_of = {p.id: p.product_tmpl_id.id for p in prods}
        tmpl_ids = set(tmpl_of.values())
        active_cid = self.env.company.id
        cat_by_tmpl = {}
        if tmpl_ids:
            for r in self.env['mrp.product.company.category'].sudo().search([
                    ('product_tmpl_id', 'in', list(tmpl_ids)),
                    ('sale_category', '!=', False)]):
                tid = r.product_tmpl_id.id
                # La empresa activa pisa a cualquier otra; si no, vale la primera.
                if r.company_id.id == active_cid or tid not in cat_by_tmpl:
                    cat_by_tmpl[tid] = r.sale_category
        names = {'A': 'Cat. A', 'B': 'Cat. B', 'C': 'Cat. C',
                 'D': 'Cat. D', 'E': 'Cat. E', '': 'Sin cat. venta'}
        agg = defaultdict(float)
        for pid, v in pairs:
            agg[cat_by_tmpl.get(tmpl_of.get(pid), '') or ''] += v
        order = ['A', 'B', 'C', 'D', 'E', '']
        return [{'key': k or 'none', 'name': names.get(k, k), 'qty': round(agg[k], 2)}
                for k in order if k in agg]

    def _mgmt_move_pieces(self, picking_type_ids, state, company, allowed_ids,
                          dt_from=None, dt_to=None, with_breakdown=False,
                          by_move=False, by_line=False):
        """Piezas movidas en las transferencias de los tipos dados, en un estado.

        Tres niveles de agregación según el indicador:

        - Transferencia (``by_move=False`` y ``by_line=False``): Despachos.
          Filtra por fecha de validación (``date_done``) y suma ``quantity``
          (piezas efectivamente despachadas) de los movimientos de los pickings.
        - Movimiento (``by_move=True``): Embalajes. Cuenta a nivel ``stock.move``
          (estado del movimiento) y suma ``product_uom_qty``. Filtra por
          ``stock.move.date`` (fecha programada en Asignado).
        - Línea de operación (``by_line=True``): Picking. Cuenta a nivel
          ``stock.move.line`` sumando ``quantity_product_uom``, EXACTAMENTE como
          el reporte nativo "Inventario → Reportes → Historial de movimientos"
          (acción stock.move.line, pivot_measures = quantity_product_uom). Un
          movimiento puede partirse en varias líneas (lotes/ubicaciones), por eso
          a nivel ``stock.move`` no coincidía con ese reporte.

        :param with_breakdown: si True, incluye el desglose por categoría de
            venta en 'rows' (se omite en los cálculos diarios para no recargar).
        :returns: dict {'configured', 'qty', 'pickings', 'rows'}.
        """
        if not picking_type_ids:
            return {'configured': False, 'qty': 0.0, 'pickings': 0, 'rows': []}
        if by_line:
            # Picking: nivel línea de operación, espejo del Historial de
            # movimientos (stock.move.line / quantity_product_uom).
            MoveLine = self.env['stock.move.line'].sudo()
            dom = [
                ('picking_type_id', 'in', picking_type_ids),
                ('state', '=', state),
                ('company_id', 'in', company.ids),
            ]
            if allowed_ids is not None:
                dom.append(('picking_type_id.warehouse_id', 'in', allowed_ids))
            if dt_from and dt_to:
                dom += [('date', '>=', dt_from), ('date', '<=', dt_to)]
            records = MoveLine.search(dom)
            pickings_count = len(records.mapped('picking_id'))
            qty_field = 'quantity_product_uom'
        elif by_move:
            # Embalajes: nivel movimiento, demanda (product_uom_qty).
            Move = self.env['stock.move'].sudo()
            dom = [
                ('picking_type_id', 'in', picking_type_ids),
                ('state', '=', state),
                ('company_id', 'in', company.ids),
            ]
            if allowed_ids is not None:
                dom.append(('picking_type_id.warehouse_id', 'in', allowed_ids))
            if dt_from and dt_to:
                dom += [('date', '>=', dt_from), ('date', '<=', dt_to)]
            records = Move.search(dom)
            pickings_count = len(records.mapped('picking_id'))
            qty_field = 'product_uom_qty'
        else:
            Picking = self.env['stock.picking'].sudo()
            dom = [
                ('picking_type_id', 'in', picking_type_ids),
                ('state', '=', state),
                ('company_id', 'in', company.ids),
            ]
            if allowed_ids is not None:
                dom.append(('picking_type_id.warehouse_id', 'in', allowed_ids))
            if dt_from and dt_to:
                dom += [('date_done', '>=', dt_from), ('date_done', '<=', dt_to)]
            pickings = Picking.search(dom)
            records = pickings.mapped('move_ids')
            pickings_count = len(pickings)
            # Despachos (done): piezas efectivamente despachadas del movimiento.
            qty_field = 'quantity'
        qty = sum(records.mapped(qty_field))
        rows = []
        if with_breakdown:
            by_prod = defaultdict(float)
            for r in records:
                if r.product_id:
                    by_prod[r.product_id.id] += (r[qty_field] or 0.0)
            rows = self._mgmt_agg_by_sale_category(list(by_prod.items()))
        return {'configured': True, 'qty': round(qty, 2),
                'pickings': pickings_count, 'rows': rows}

    def _mgmt_dispatch_by_order_month(self, picking_type_ids, company, allowed_ids,
                                      dt_from, dt_to):
        """Desglosa las piezas despachadas del mes (los MISMOS movimientos que la
        card de Despacho) por el MES de la fecha de la orden de venta asociada.

        Permite ver cuánto de lo despachado en el mes corresponde a pedidos de
        meses anteriores (habitualmente se despachan pedidos viejos). La suma de
        las filas coincide con el total de la card de Despacho.

        :returns: list[dict] {'ym', 'label', 'qty'} ordenada por mes DESCENDENTE
            (lo más reciente primero); los despachos sin orden de venta quedan al
            final con label 'Sin pedido'.
        """
        if not picking_type_ids:
            return []
        dom = [
            ('picking_type_id', 'in', picking_type_ids),
            ('state', '=', 'done'),
            ('company_id', 'in', company.ids),
        ]
        if allowed_ids is not None:
            dom.append(('picking_type_id.warehouse_id', 'in', allowed_ids))
        if dt_from and dt_to:
            dom += [('date_done', '>=', dt_from), ('date_done', '<=', dt_to)]
        pickings = self.env['stock.picking'].sudo().search(dom)
        by_month = defaultdict(float)
        for move in pickings.mapped('move_ids'):
            so = move.picking_id.sale_id
            if so and so.date_order:
                local = fields.Datetime.context_timestamp(self, so.date_order)
                ym = '%04d-%02d' % (local.year, local.month)
            else:
                ym = None
            by_month[ym] += move.quantity or 0.0
        out = []
        for ym, q in by_month.items():
            if q <= 0:
                continue
            if ym:
                y, m = ym.split('-')
                label = '%s %s' % (_MGMT_MONTHS_ES[int(m) - 1], y)
            else:
                label = _('Sin pedido')
            out.append({'ym': ym or '0000-00', 'label': label, 'qty': round(q, 2)})
        out.sort(key=lambda r: r['ym'], reverse=True)
        return out

    # ── Punto de entrada del panel ───────────────────────────────────────────

    @api.model
    def get_management_overview(self, month=None):
        """RPC del panel de Gerencia: aplica el guard de permisos y delega el
        cálculo en _get_management_overview_data (que reutiliza el reporte PDF).

        :param month: str 'YYYY-MM'. None ⇒ mes en curso.
        :returns: ver _get_management_overview_data.
        """
        self._ensure_planner_group(_GRP_READ, _GRP_ADMIN)
        return self._get_management_overview_data(month)

    @api.model
    def action_download_management_report(self, month=None):
        """RPC del botón "Descargar PDF" del panel de Gerencia: genera el PDF del
        Resumen diario para el mes indicado EXACTAMENTE como el que se envía por mail
        (_render_qweb_pdf con data), lo guarda como adjunto y devuelve una acción de
        descarga directa.

        Se renderiza server-side (no vía report_action) porque mrp.planner.dashboard
        es un TransientModel: el re-render que dispara el cliente no reencuentra el
        registro ni el ``data`` y baja una hoja en blanco.

        El PDF se calcula a nivel empresa completa (force_all_warehouses) y con las
        empresas del selector multiempresa nativo (self.env.companies), para que el
        documento descargado refleje el alcance que el usuario ve en pantalla.

        :param month: str 'YYYY-MM'. None ⇒ mes en curso.
        :returns: dict ir.actions.act_url que descarga el PDF.
        """
        self._ensure_planner_group(_GRP_READ, _GRP_ADMIN)
        companies = self.env.companies or self.env.company
        primary = companies[:1] or self.env.company
        today = fields.Date.context_today(self)
        if not month:
            month = '%04d-%02d' % (today.year, today.month)

        rec = self.create({})
        pdf_content, _ct = self.env['ir.actions.report'].sudo().with_company(
            primary).with_context(allowed_company_ids=companies.ids)._render_qweb_pdf(
            'odoo_mrp_planner.action_report_management_daily', rec.ids,
            data={'company_ids': companies.ids, 'month': month,
                  'report_date': fields.Date.to_string(today)})

        company_label = ', '.join(companies.mapped('name'))
        fname = _('Resumen diario %(company)s %(date)s.pdf',
                  company=company_label, date=today)
        attachment = self.env['ir.attachment'].sudo().create({
            'name': fname,
            'type': 'binary',
            'datas': base64.b64encode(pdf_content),
            'mimetype': 'application/pdf',
        })
        return {
            'type': 'ir.actions.act_url',
            'url': '/web/content/%s?download=true' % attachment.id,
            'target': 'self',
        }

    def _get_management_overview_data(self, month=None, force_all_warehouses=False,
                                      invoice_companies=None):
        """Consolida todos los indicadores del Resumen diario para un mes, SIN el
        guard de permisos, para reutilizarlo desde el reporte PDF / cron (que corren
        sin usuario del panel).

        :param month: str 'YYYY-MM'. None ⇒ mes en curso.
        :param force_all_warehouses: si True, ignora el filtro de depósitos del
            usuario (el reporte de Gerencia es a nivel empresa completa). El panel
            lo deja en False para respetar los permisos por depósito del usuario.
        :param invoice_companies: recordset de empresas. Si se pasa (modo INFORME/PDF),
            FACTURADO se filtra por estas empresas y el RESTO de los indicadores toma
            TODAS las empresas del sistema. Si es None (panel), todos los indicadores
            usan self.env.companies (el selector multiempresa nativo).
        :returns: dict con demand/invoiced/produced (rows por categoría + total)
            y dispatch/packing/picking (piezas), más los aportes de hoy/ayer
            (solo si el mes es el actual) para la variación diaria.
        """
        # La empresa activa se usa solo para moneda y config de tipos de operación.
        active = self.env.company
        report_mode = invoice_companies is not None
        if report_mode:
            # Modo informe (PDF): facturado por las empresas de la config; el resto,
            # TODAS las empresas del sistema (la config de empresas no las limita).
            # La config OPERATIVA (tipos de op., depósitos/estados de producido) se
            # toma de la empresa que la tenga armada (p. ej. la operación vive en
            # "Fábrica" aunque el informe sea de otra empresa) → op_company.
            invoice_co = invoice_companies
            all_co = self.env['res.company'].sudo().search([])
            op_company = self._mgmt_operational_config().company_id or self.env.company
        else:
            # Panel: todos los indicadores respetan el selector multiempresa nativo.
            invoice_co = self.env.companies
            all_co = self.env.companies
            op_company = self.env.company
        # `op_self` resuelve get_config() → config operativa (estados/fecha del
        # producido). `cfg` se lee de esa misma empresa (tipos de op., depósitos).
        op_self = self.with_company(op_company)
        today = fields.Date.context_today(self)
        if not month:
            month = '%04d-%02d' % (today.year, today.month)
        first, last = self._mgmt_month_range(month)

        d_from = fields.Date.to_string(first)
        d_to = fields.Date.to_string(last)
        dt_from = d_from + ' 00:00:00'
        dt_to = d_to + ' 23:59:59'

        if force_all_warehouses:
            allowed_ids = None
        else:
            allowed_ids = self._get_wh_domains().allowed_ids
        no_access = allowed_ids is not None and not allowed_ids

        cfg = op_self.env['mrp.reschedule.config'].get_config()
        disp_types = cfg.management_dispatch_picking_type_ids.ids
        pack_types = cfg.management_packing_picking_type_ids.ids
        pick_types = cfg.management_picking_picking_type_ids.ids
        prod_wh_ids = cfg.management_production_warehouse_ids.ids

        is_current = (first.year == today.year and first.month == today.month)

        if no_access:
            empty = {'rows': [], 'total_qty': 0.0}
            empty_inv = {'rows': [], 'total_qty': 0.0, 'total_amount': 0.0}
            zero = {'configured': True, 'qty': 0.0, 'pickings': 0, 'rows': []}
            return {
                'month': month, 'is_current': is_current,
                'currency': active.currency_id.symbol or '$',
                'demand': empty, 'invoiced': empty_inv, 'produced': dict(empty),
                'dispatch': zero, 'packing': zero, 'picking': zero,
                'service': {'ordered': 0.0, 'delivered': 0.0, 'rate': None,
                            'worked_orders': 0, 'total_orders': 0, 'worked_so_ids': []},
                'scrap': {'qty': 0.0, 'produced': 0.0, 'rate': None,
                          'products': 0, 'ops': 0},
                'rate_green_pct': (cfg.customer_analysis_delivery_warn_pct if cfg else 0) or 80,
                'rate_warn_pct':  (cfg.customer_analysis_delivery_crit_pct if cfg else 0) or 60,
                'daily': {},
            }

        # Facturado: SOLO las empresas seleccionadas (en el panel = selector; en el
        # informe = config). El resto de indicadores usa all_co (en el informe, todas
        # las del sistema; en el panel, el selector).
        demand = self._mgmt_demand(dt_from, dt_to, all_co, allowed_ids)
        invoiced = self._mgmt_invoiced(d_from, d_to, invoice_co)
        produced = op_self._mgmt_produced(dt_from, dt_to, all_co, allowed_ids, prod_wh_ids)
        dispatch = self._mgmt_move_pieces(disp_types, 'done', all_co, allowed_ids,
                                          dt_from, dt_to, with_breakdown=True)
        # Embalajes/Picking filtran por fecha programada del movimiento, que es
        # un datetime UTC: usamos cotas del mes ajustadas a la TZ del usuario
        # para espejar el reporte nativo de inventario (ver _mgmt_move_pieces).
        mdt_from, mdt_to = self._mgmt_month_bounds_utc(first, last)
        packing = self._mgmt_move_pieces(pack_types, 'assigned', all_co, allowed_ids,
                                         mdt_from, mdt_to, with_breakdown=True, by_move=True)
        # Picking: a nivel línea (stock.move.line) para coincidir con el reporte
        # nativo Historial de movimientos. Embalajes queda a nivel movimiento
        # (by_move) porque así ya coincide — no se toca.
        picking = self._mgmt_move_pieces(pick_types, 'assigned', all_co, allowed_ids,
                                         mdt_from, mdt_to, with_breakdown=True, by_line=True)
        service = self._mgmt_service_rate_report(dt_from, dt_to, all_co, allowed_ids)
        # Tasa de scrap del mes (mismo criterio que Análisis de producción). Se
        # calcula sobre la empresa operativa (donde vive la producción).
        scrap = op_self._mgmt_scrap_report(d_from, d_to)
        # Desglose del despacho por mes de la orden de venta (pedidos viejos).
        dispatch['by_order_month'] = self._mgmt_dispatch_by_order_month(
            disp_types, all_co, allowed_ids, dt_from, dt_to)

        # ── Variación diaria (solo mes en curso; snapshots quedan sin delta) ──
        daily = {}
        if is_current:
            yesterday = today - relativedelta(days=1)
            td_f, td_t = self._mgmt_day_bounds(today)
            yd_f, yd_t = self._mgmt_day_bounds(yesterday)
            td_s, yd_s = fields.Date.to_string(today), fields.Date.to_string(yesterday)

            inv_today = self._mgmt_invoiced_day(td_s, td_s, invoice_co)
            inv_yest = self._mgmt_invoiced_day(yd_s, yd_s, invoice_co)
            daily = {
                'demand': {
                    'today': round(self._mgmt_demand_qty(td_f, td_t, all_co, allowed_ids), 2),
                    'yesterday': round(self._mgmt_demand_qty(yd_f, yd_t, all_co, allowed_ids), 2),
                },
                'invoiced_qty': {
                    'today': round(inv_today[0], 2), 'yesterday': round(inv_yest[0], 2),
                },
                'invoiced_amount': {
                    'today': round(inv_today[1], 2), 'yesterday': round(inv_yest[1], 2),
                },
                'dispatch': {
                    'today': self._mgmt_move_pieces(disp_types, 'done', all_co,
                                                    allowed_ids, td_f, td_t)['qty'],
                    'yesterday': self._mgmt_move_pieces(disp_types, 'done', all_co,
                                                        allowed_ids, yd_f, yd_t)['qty'],
                },
                'produced': {
                    'today': round(op_self._mgmt_produced_qty(td_f, td_t, all_co, allowed_ids, prod_wh_ids), 2),
                    'yesterday': round(op_self._mgmt_produced_qty(yd_f, yd_t, all_co, allowed_ids, prod_wh_ids), 2),
                },
            }

        return {
            'month': month,
            'is_current': is_current,
            'currency': active.currency_id.symbol or '$',
            'company_name': active.name,
            'demand': demand,
            'invoiced': invoiced,
            'produced': produced,
            'dispatch': dispatch,
            'packing': packing,
            'picking': picking,
            'service': service,
            'scrap': scrap,
            # Umbrales de color de la tasa de servicio: mismos que el panel de
            # Ventas y el análisis de clientes (Ajustes → Ventas).
            'rate_green_pct': (cfg.customer_analysis_delivery_warn_pct if cfg else 0) or 80,
            'rate_warn_pct':  (cfg.customer_analysis_delivery_crit_pct if cfg else 0) or 60,
            'daily': daily,
        }

    # ── Envío del Resumen diario por mail (cron + botón manual) ──────────────

    @api.model
    def _management_report_tz(self, cfg):
        """Zona horaria en la que se interpreta la hora de envío configurada.

        NO usamos la TZ del usuario que ejecuta el cron: en Odoo.sh el cron corre
        como OdooBot (sin TZ → UTC), por lo que '08:00' terminaba disparándose a
        las 05:00 hora local (Argentina = UTC-3). Resolvemos contra la empresa de
        la configuración (su contacto), con respaldos deterministas."""
        name = (
            (cfg.company_id.partner_id.tz if cfg and cfg.company_id else False)
            or self.env.company.partner_id.tz
            or self.env.user.tz
            or 'America/Argentina/Buenos_Aires'
        )
        try:
            return pytz.timezone(name)
        except Exception:
            return pytz.timezone('America/Argentina/Buenos_Aires')

    # Ventana de disparo (en minutos) a partir de la hora exacta configurada. El
    # cron corre cada 15 min; 20 garantiza que al menos un tick caiga dentro de la
    # ventana (20 > 15), y la marca de "último envío" del día evita repetir si
    # llegan a entrar dos ticks. Es lo que da la precisión al minuto: el envío sale
    # dentro de los ~20 min posteriores a la hora:minuto elegidos.
    _MGMT_REPORT_WINDOW_MIN = 20

    @api.model
    def _cron_send_management_report(self):
        """Cron cada 15 min: por cada configuración con el envío activo, si es
        día hábil (lunes a viernes), la hora:minuto local cae dentro de la ventana
        de la hora configurada y no se envió hoy, manda el PDF. Sábados y domingos
        el automático no se envía (el botón manual "Enviar ahora" sí puede).

        La hora se evalúa en la zona horaria de la empresa de la configuración (su
        contacto; ver _management_report_tz), no en la del usuario del cron. Respeta
        los minutos: 'management_report_hour' = 15.5 → 15:30."""
        configs = self.env['mrp.reschedule.config'].sudo().search([
            ('management_report_enabled', '=', True),
        ])
        if not configs:
            return
        now_utc = pytz.utc.localize(datetime.utcnow())
        for cfg in configs:
            try:
                now_local = now_utc.astimezone(self._management_report_tz(cfg))
                today_local = now_local.date()
                # Solo de lunes a viernes (en la TZ de la empresa): los fines de
                # semana no se envía el automático. El botón "Enviar ahora" manual
                # no pasa por acá, así que se puede mandar igual un sábado/domingo.
                if now_local.weekday() >= 5:
                    continue
                if cfg.management_report_last_sent_date == today_local:
                    continue
                target_min = int(round((cfg.management_report_hour or 0.0) * 60))
                now_min = now_local.hour * 60 + now_local.minute
                if not (0 <= now_min - target_min < self._MGMT_REPORT_WINDOW_MIN):
                    continue
                if not cfg._management_report_recipient_emails():
                    _logger.warning('[MgmtReport] Config %s sin destinatarios; se omite.', cfg.id)
                    continue
                if self._send_management_report(cfg, manual=False):
                    cfg.sudo().management_report_last_sent_date = today_local
            except Exception as e:
                _logger.error('[MgmtReport] Error enviando config %s: %s', cfg.id, e, exc_info=True)

    def _send_management_report(self, cfg, manual=False):
        """Genera el PDF del Resumen diario de la empresa de la config y lo envía
        como correo DIRECTO (mail.mail) a los destinatarios configurados.

        Correo directo (no notificación de Odoo) para que llegue por mail aunque el
        destinatario sea un usuario con notificaciones en bandeja. Lo usan el cron
        y el botón "Enviar ahora".

        :param manual: si True (botón), propaga errores de envío al usuario; el cron
            los deja registrados en el log.
        :returns: True si se envió.
        """
        companies = cfg.management_report_company_ids or cfg.company_id or self.env.company
        primary = companies[:1]   # empresa principal: remitente, moneda, etc.

        # Destinatarios resueltos en vivo (grupo Gerencia + adicionales − excluidos
        # + emails sueltos); refleja siempre la membresía actual de los grupos.
        emails = cfg._management_report_recipient_emails()
        if not emails:
            _logger.warning('[MgmtReport] Config %s sin emails válidos; no se envía.', cfg.id)
            return False

        tz = self._management_report_tz(cfg)
        today_local = pytz.utc.localize(datetime.utcnow()).astimezone(tz).date()
        month = '%04d-%02d' % (today_local.year, today_local.month)
        date_str = today_local.strftime('%d/%m/%Y')
        company_label = ', '.join(companies.mapped('name'))

        # El PDF se calcula a nivel empresa completa (force_all_warehouses) y con las
        # empresas reportadas fijadas en el contexto (consolida como el panel; afecta
        # el free_qty por empresa de la tasa de servicio).
        rec = self.create({})
        pdf_content, _ct = self.env['ir.actions.report'].sudo().with_company(
            primary).with_context(allowed_company_ids=companies.ids)._render_qweb_pdf(
            'odoo_mrp_planner.action_report_management_daily', rec.ids,
            data={'company_ids': companies.ids, 'month': month,
                  'report_date': fields.Date.to_string(today_local)})

        fname = _('Resumen diario %(company)s %(date)s.pdf',
                  company=company_label, date=today_local)
        attachment = self.env['ir.attachment'].sudo().create({
            'name': fname,
            'type': 'binary',
            'datas': base64.b64encode(pdf_content),
            'mimetype': 'application/pdf',
        })
        subject = _('Resumen diario de Gerencia — %(company)s — %(date)s',
                    company=company_label, date=date_str)
        body = _(
            '<p>Hola,</p>'
            '<p>Adjuntamos el <strong>Resumen diario de Gerencia</strong> de '
            '%(company)s correspondiente al %(date)s, con la demanda, facturado, '
            'producido, despachos, embalajes, picking y la tasa de servicio del mes.</p>'
            '<p>Este correo se genera automáticamente desde el módulo de KPIs.</p>'
            '<p>Saludos.</p>',
            company=company_label, date=date_str)
        mail = self.env['mail.mail'].sudo().create({
            'subject': subject,
            'body_html': body,
            'email_from': primary.email or (self.env.user.email_formatted or False),
            'email_to': ','.join(sorted(emails)),
            'attachment_ids': [(4, attachment.id)],
            'auto_delete': True,
        })
        mail.send(raise_exception=manual)
        _logger.info('[MgmtReport] Enviado a %s (config %s, manual=%s).',
                     ', '.join(sorted(emails)), cfg.id, manual)
        return True
