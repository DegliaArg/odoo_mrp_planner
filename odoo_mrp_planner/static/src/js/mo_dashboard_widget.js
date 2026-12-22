/** @odoo-module **/

/**
 * @description Widget de órdenes de fabricación para el dashboard de KPIs.
 *   Muestra KPIs de OFs, solicitudes de programación y comparativo producción vs plan.
 *   Paginado y ordenamiento server-side para OFs y solicitudes; client-side para comparativo.
 * @fires RPC mrp.planner.dashboard.get_mo_widget_data — KPIs + lista de OFs paginada
 *   @returns {{ kpis: {total,in_progress,delayed,reschedule,done,partial}, mos: MoRow[] }}
 * @fires RPC mrp.planner.dashboard.get_request_widget_data — solicitudes de programación
 *   @returns {{ kpis: {active,calculated,reschedule,mos_delayed}, requests: ReqRow[] }}
 * @fires RPC mrp.planner.dashboard.get_comparison_data — comparativo plan vs producido
 *   @returns {{ kpis: {planned,produced,pct,ofs_done,desvio,ofs_in_progress,ofs_cancelled,cancel_enabled},
 *              items: CmpRow[], total: number, mo_mode: string }}
 * @fires RPC mrp.planner.dashboard.get_mo_warehouses — lista de almacenes disponibles
 * @listens onMounted — carga almacenes y datos iniciales
 * @listens onPatched — resincroniza altura de paneles
 */

import { Component, useState, onMounted, onPatched, useRef } from "@odoo/owl";
import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";
import { useColManager } from "./column_manager";
import { restoreFilters, saveFilters } from "./filter_persistence";

// Estado de filtros que sobrevive al remontaje del widget (volver de una sublista)
// y a la sesión del navegador.
const MO_PERSIST_KEYS = [
    'tab', 'selectedWarehouseId', 'dateFrom', 'dateTo',
    'sortField', 'sortDir', 'page', 'pageSize',
    'ofsSearch', 'cmpSearch', 'reqSearch',
];

const MO_OF_COLS = [
    { key: 'name',             label: 'Referencia',    width: 130, sortKey: 'name',             title: 'Número de la orden de fabricación.' },
    { key: 'product',          label: 'Producto',      width: 210, sortKey: 'product',           title: 'Producto a fabricar en esta OF.' },
    { key: 'date_finished',    label: 'Fin planificado', width: 130, sortKey: 'date_finished',  title: 'Fecha de finalización planificada (date_finished).' },
    { key: 'state',            label: 'Estado',        width: 105, sortKey: 'state',             title: 'Estado actual de la OF: Confirmada / En progreso / Por cerrar / Completada.' },
    { key: 'pending_delivery', label: 'Entregas',      width: 85,  sortKey: 'pending_delivery',  align: 'end', title: 'Entregas pendientes del producto.' },
];

const MO_SCHED_COLS = [
    { key: 'name',      label: 'Referencia',       width: 200, sortKey: 'name',       title: 'Identificador de la solicitud de programación.' },
    { key: 'start_from',label: 'Disponible desde', width: 155, sortKey: 'start_from', title: 'Fecha más temprana desde la que el material está disponible.' },
    { key: 'state',     label: 'Estado',           width: 100, sortKey: 'state',      title: 'Estado de la solicitud: Borrador / Calculada / Confirmada.' },
];

const MO_COMP_COLS = [
    { key: 'product',      label: 'Producto',   width: 250, sortKey: 'product',      title: 'Nombre del producto fabricado.' },
    { key: 'last_date',    label: 'Fecha',      width: 110, sortKey: 'last_date',    align: 'center', title: 'Última fecha entre las OFs del producto en el período (una fila agrupa varias OFs). Sigue el criterio de fechas configurado (fin / inicio).' },
    { key: 'planned_qty',  label: 'Programado', width: 100, sortKey: 'planned_qty',  align: 'end', title: 'Total de unidades planificadas en OFs del período.' },
    { key: 'produced_qty', label: 'Producido',  width: 100, sortKey: 'produced_qty', align: 'end', title: 'Total de unidades producidas y registradas.' },
    { key: 'pct',          label: '%',          width: 80,  sortKey: 'pct',          align: 'end', title: 'Cumplimiento = Producido ÷ Programado × 100.' },
];

/**
 * Convierte un objeto Date en string con formato YYYY-MM-DD.
 * @param {Date} d - Fecha a convertir.
 * @returns {string} Fecha en formato ISO local (sin zona horaria).
 */
function toDateStr(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

class MoDashboardWidget extends Component {
    static template = "odoo_mrp_planner.MoDashboardWidget";
    static components = {};
    static props = {
        record: { type: Object },
        "*": true,
    };

    /**
     * Inicializa servicios ORM y action, gestores de columnas, estado reactivo y
     * ciclos de vida del componente. Calcula el rango de fechas del mes actual como
     * valor inicial de los filtros dateFrom / dateTo.
     */
    setup() {
        this.orm    = useService("orm");
        this.action = useService("action");
        this.notification = useService("notification");
        this._root   = useRef("moRoot");
        this.colsOf  = useColManager('mo_ofs',        MO_OF_COLS);
        this.colsReq = useColManager('mo_requests',   MO_SCHED_COLS);
        this.colsComp= useColManager('mo_comparison', MO_COMP_COLS);

        const now          = new Date();
        const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const lastOfMonth  = new Date(now.getFullYear(), now.getMonth() + 1, 0);

        this.state = useState({
            tab:            "ofs",     // "ofs" | "requests" | "comparison"
            warehouses:          [],
            selectedWarehouseId: null,
            dateFrom:    toDateStr(firstOfMonth),
            dateTo:         toDateStr(lastOfMonth),
            loading:        true,
            sortField:      null,
            sortDir:        "asc",
            page:           1,
            pageSize:       50,
            enable_scheduling: true,
            // OFs
            ofs_kpis:      { total: 0, in_progress: 0, delayed: 0, reschedule: 0, done: 0, partial: 0 },
            ofs_date_mode: 'finish_date',  // modo de filtro de fecha usado por get_mo_kpi_counts
            mos:           [],
            // Programaciones
            req_kpis:    { active: 0, calculated: 0, reschedule: 0, mos_delayed: 0, exec_rate: 0, exec_running: 0, exec_total: 0, no_materials: 0 },
            requests:    [],
            // Comparativo
            cmp_kpis:      { planned: 0, produced: 0, pct: 0, ofs_done: 0, desvio: 0, ofs_in_progress: 0,
                             ofs_cancelled: 0, cancel_enabled: false,
                             weight_mode: 'cost', fill_cap: true, on_target: 0, planned_products: 0, excluded: 0 },
            comparison:    [],
            cmp_total:     0,
            cmp_mode:      'finish_date',
            cmpSearch:     '',
            reqSearch:     '',
            ofsSearch:     '',
        });

        // Restaurar filtros de la última visita (por empresa). Se guarda en cada
        // _loadData(), el punto único por el que pasa todo cambio de filtro.
        const companyId = this.env.services.company?.currentCompany?.id || 0;
        this._persistKey = `mo_dashboard.${companyId}`;
        restoreFilters(this._persistKey, this.state, MO_PERSIST_KEYS);

        onMounted(async () => {
            try {
                await Promise.all([this._loadWarehouses(), this._loadData()]);
                requestAnimationFrame(() => this._syncH());
            } catch (e) {
                if (e.message !== "Component is destroyed") throw e;
            }
        });
        onPatched(() => requestAnimationFrame(() => this._syncH()));
    }

    /** @returns {Promise<void>} Carga almacenes disponibles y flag de programación */
    async _loadWarehouses() {
        const res = await this.orm.call("mrp.planner.dashboard", "get_mo_warehouses", []);
        this.state.warehouses = res.warehouses;
        this.state.enable_scheduling = res.enable_scheduling;
        if (!res.enable_scheduling && this.state.tab === 'requests') {
            this.state.tab = 'ofs';
        }
    }

    /** @returns {Promise<void>} Carga datos desde el servidor y actualiza state */
    async _loadData() {
        saveFilters(this._persistKey, this.state, MO_PERSIST_KEYS);
        this.state.loading = true;
        try {
            if (this.state.tab === "ofs") {
                const [d, kpis] = await Promise.all([
                    this.orm.call("mrp.planner.dashboard", "get_mo_widget_data", [
                        this.state.dateFrom,
                        this.state.dateTo,
                        this.state.selectedWarehouseId || null,
                        this.state.sortField || null,
                        this.state.sortDir,
                        this.state.page,
                        this.state.pageSize,
                        null,
                        this.state.ofsSearch || null,
                    ]),
                    this.orm.call("mrp.planner.dashboard", "get_mo_kpi_counts", [
                        this.state.dateFrom,
                        this.state.dateTo,
                        this.state.selectedWarehouseId || null,
                    ]),
                ]);
                this.state.ofs_kpis      = kpis;
                this.state.ofs_date_mode = kpis.mode || 'finish_date';
                this.state.mos           = d.mos;
            } else if (this.state.tab === "requests") {
                const d = await this.orm.call("mrp.planner.dashboard", "get_request_widget_data", [
                    this.state.sortField || null,
                    this.state.sortDir,
                    this.state.page,
                    this.state.pageSize,
                    this.state.reqSearch || null,
                ]);
                this.state.req_kpis  = d.kpis;
                this.state.requests  = d.requests;
            } else {
                const d = await this.orm.call("mrp.planner.dashboard", "get_comparison_data", [
                    this.state.dateFrom,
                    this.state.dateTo,
                    this.state.selectedWarehouseId || null,
                    this.state.page,
                    this.state.pageSize,
                    this.state.sortField || null,
                    this.state.sortDir,
                    this.state.cmpSearch || null,
                ]);
                this.state.cmp_kpis   = d.kpis;
                this.state.comparison = d.items;
                this.state.cmp_total  = d.total || 0;
                this.state.cmp_mode   = d.mo_mode || 'finish_date';
            }
        } catch (e) {
            console.error("[MoDashboardWidget]", e);
        } finally {
            this.state.loading = false;
        }
    }

    /**
     * Cambia la pestaña activa y recarga los datos correspondientes.
     * Resetea la paginación y el ordenamiento para evitar estados inconsistentes
     * entre pestañas que manejan columnas diferentes.
     * @param {"ofs"|"requests"|"comparison"} tab - Pestaña destino.
     */
    setTab(tab) {
        if (this.state.tab === tab) return;
        this.state.tab = tab;
        this.state.sortField = null;
        this.state.sortDir = "asc";
        this.state.page = 1;
        this._loadData().then(() => requestAnimationFrame(() => this._syncH()));
    }

    /** Iguala la altura del panel de tabla a la del panel de KPIs */
    _syncH() {
        const root = this._root.el;
        if (!root) return;
        const kpiEl    = root.querySelector('.o_kpi_height_src');
        const tableEl  = root.querySelector('.o_table_scroll');
        if (!kpiEl || !tableEl) return;
        tableEl.style.height = '0';
        const searchEl = root.querySelector('.o_above_table_search');
        const searchH  = searchEl ? (searchEl.offsetHeight + 8) : 0;
        const h = kpiEl.offsetHeight - searchH;
        tableEl.style.height = Math.max(h, 150) + 'px';
    }

    /**
     * Actualiza el filtro de fecha inicial y recarga datos desde la página 1.
     * @param {Event} ev - Evento change del input[type=date].
     */
    onDateFromChange(ev) {
        this.state.dateFrom = ev.target.value;
        if (this.state.dateFrom > this.state.dateTo) this.state.dateTo = this.state.dateFrom;
        this.state.page = 1;
        this._loadData();
    }

    /**
     * Actualiza el filtro de fecha final y recarga datos desde la página 1.
     * @param {Event} ev - Evento change del input[type=date].
     */
    onDateToChange(ev) {
        this.state.dateTo = ev.target.value;
        if (this.state.dateTo < this.state.dateFrom) this.state.dateFrom = this.state.dateTo;
        this.state.page = 1;
        this._loadData();
    }

    /**
     * Actualiza el filtro de sector/tag y recarga datos desde la página 1.
     * @param {Event} ev - Evento change del select de categorías de WC.
     */
    onWarehouseChange(ev) { this.state.selectedWarehouseId = ev.target.value || null; this.state.page = 1; this._loadData(); }

    /**
     * Indica si se deben mostrar los filtros de fecha y sector.
     * La pestaña "requests" no aplica estos filtros porque las programaciones
     * no tienen rango de fechas propio.
     * @returns {boolean}
     */
    get showFilters() { return this.state.tab !== "requests"; }

    setOfsSearch(text) {
        this.state.ofsSearch = text;
        this.state.page = 1;
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => this._loadData(), 300);
    }

    setCmpSearch(text) {
        this.state.cmpSearch = text;
        this.state.page = 1;
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => this._loadData(), 300);
    }

    setReqSearch(text) {
        this.state.reqSearch = text;
        this.state.page = 1;
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => this._loadData(), 300);
    }

    // ── Exportar Excel ─────────────────────────────────────────────────────────

    /**
     * Exporta la tabla de la pestaña activa a Excel (.xlsx), con TODAS las páginas
     * y respetando los filtros vigentes. El armado es server-side (openpyxl);
     * acá solo se dispara la descarga de la URL que devuelve el backend.
     */
    async exportExcel() {
        try {
            let res;
            if (this.state.tab === "ofs") {
                res = await this.orm.call("mrp.planner.dashboard", "get_mo_ofs_export", [
                    this.state.dateFrom,
                    this.state.dateTo,
                    this.state.selectedWarehouseId || null,
                    this.state.sortField || null,
                    this.state.sortDir,
                    this.state.ofsSearch || null,
                ]);
            } else if (this.state.tab === "requests") {
                res = await this.orm.call("mrp.planner.dashboard", "get_mo_requests_export", [
                    this.state.sortField || null,
                    this.state.sortDir,
                    this.state.reqSearch || null,
                ]);
            } else {
                res = await this.orm.call("mrp.planner.dashboard", "get_mo_comparison_export", [
                    this.state.dateFrom,
                    this.state.dateTo,
                    this.state.selectedWarehouseId || null,
                    this.state.sortField || null,
                    this.state.sortDir,
                    this.state.cmpSearch || null,
                ]);
            }
            this._handleExportResult(res);
        } catch (e) {
            console.error("[MoDashboardWidget] export", e);
            this.notification.add("No se pudo generar el archivo de exportación.", { type: "danger" });
        }
    }

    /** Dispara la descarga de la URL del export o muestra el error del backend. */
    _handleExportResult(res) {
        if (res && res.url) {
            this.action.doAction({ type: "ir.actions.act_url", url: res.url, target: "self" });
        } else if (res && res.error) {
            this.notification.add(
                `${res.error}. Instalá la librería openpyxl en el servidor para exportar a Excel.`,
                { type: "danger" });
        }
    }

    // ── Navegación OFs ───────────────────────────────────────────────────────

    /**
     * Abre la vista lista/form de mrp.production aplicando el dominio indicado.
     * Excluye siempre las OFs de subcontratación para no mezclar flujos.
     * @param {string} name - Título de la ventana de acción.
     * @param {Array} domain - Dominio Odoo adicional para filtrar las OFs.
     * @param {Object} [context] - Contexto opcional (ej. search_default_* para
     *   facetas de búsqueda que el usuario puede quitar desde la barra).
     */
    _navigate(name, domain, context) {
        const baseDomain = [...domain, ["location_src_id.is_subcontracting_location", "!=", true]];
        if (this.state.selectedWarehouseId) {
            baseDomain.push(["picking_type_id.warehouse_id", "=", parseInt(this.state.selectedWarehouseId)]);
        }
        this.action.doAction({
            type: "ir.actions.act_window", name,
            res_model: "mrp.production", view_mode: "list,form",
            views: [[false, "list"], [false, "form"]],
            domain: baseDomain,
            context: context || {},
            target: "current",
        });
    }

    /**
     * Convierte una fecha local 'YYYY-MM-DD' al string UTC equivalente para dominios Odoo.
     * Odoo almacena datetimes en UTC; pasar '2026-07-01 00:00:00' UTC cuando el usuario
     * está en UTC-3 incluye incorrectamente OFs del 30/06 local (01:00-02:59 UTC del 1/7).
     * @param {string} dateStr - Fecha local 'YYYY-MM-DD'.
     * @param {boolean} endOfDay - Si true usa 23:59:59 local; si false usa 00:00:00 local.
     * @returns {string} Datetime UTC 'YYYY-MM-DD HH:MM:SS'.
     */
    _toUtcStr(dateStr, endOfDay = false) {
        const dt = new Date(dateStr + (endOfDay ? 'T23:59:59' : 'T00:00:00'));
        return dt.toISOString().replace('T', ' ').slice(0, 19);
    }

    /**
     * Construye el fragmento de dominio de rango de fechas según los filtros activos.
     * Usa el mismo campo que el backend (comparison_date_mode vía ofs_date_mode) para que
     * la navegación cubra exactamente los mismos registros que los KPIs.
     *   - 'finish_date' → filtra por date_finished
     *   - 'start_date'  → filtra por date_start
     *   - 'overlap' / 'proportional' → date_start <= dateTo AND date_finished >= dateFrom
     * @returns {Array} Tuplas de dominio Odoo para dateFrom y/o dateTo.
     */
    _dateDomain() {
        const mode    = this.state.ofs_date_mode || 'finish_date';
        const dfrom   = this.state.dateFrom;
        const dto     = this.state.dateTo;
        if (mode === 'start_date') {
            const d = [];
            if (dfrom) d.push(["date_start", ">=", this._toUtcStr(dfrom)]);
            if (dto)   d.push(["date_start", "<=", this._toUtcStr(dto, true)]);
            return d;
        }
        if (mode === 'overlap' || mode === 'proportional') {
            const d = [];
            if (dto)   d.push(["date_start",    "<=", this._toUtcStr(dto, true)]);
            if (dfrom) d.push("|", ["date_finished", ">=", this._toUtcStr(dfrom)],
                                   ["date_finished", "=",  false]);
            return d;
        }
        // 'finish_date' (default)
        const d = [];
        if (dfrom) d.push(["date_finished", ">=", this._toUtcStr(dfrom)]);
        if (dto)   d.push(["date_finished", "<=", this._toUtcStr(dto, true)]);
        return d;
    }

    /** Navega a la lista de OFs activas (excluye done, cancel y draft) del período. */
    onClickTotal()      { this._navigate("OFs activas",     [["state", "not in", ["done", "cancel", "draft"]], ...this._dateDomain()]); }

    /** Navega a la lista de OFs en progreso o por cerrar del período. */
    onClickInProgress() { this._navigate("OFs en progreso", [["state", "in", ["progress", "to_close"]], ...this._dateDomain()]); }

    /** Navega a las OFs atrasadas: estado no terminal y date_finished menor al momento actual. */
    onClickDelayed() {
        const now = new Date().toISOString();
        this._navigate("OFs atrasadas", [
            ["state", "not in", ["done", "cancel", "draft"]], ["date_finished", "<", now], ...this._dateDomain(),
        ]);
    }
    /** Navega a las OFs marcadas con x_reschedule_needed que aún no finalizaron. */
    onClickReschedule() {
        this._navigate("Para reprogramar", [
            ["state", "not in", ["done", "cancel", "draft"]], ["x_reschedule_needed", "=", true], ...this._dateDomain(),
        ]);
    }

    /** Navega a las OFs con state=done dentro del rango de fechas seleccionado. */
    onClickDone() {
        this._navigate("OFs finalizadas", [
            ["state", "=", "done"],
            ["date_finished", ">=", this._toUtcStr(this.state.dateFrom)],
            ["date_finished", "<=", this._toUtcStr(this.state.dateTo, true)],
        ]);
    }

    /** Navega a las OFs con state=to_close (producción terminada, pendiente de cierre formal). */
    onClickPartial() {
        this._navigate("Por cerrar", [["state", "=", "to_close"], ...this._dateDomain()]);
    }

    /** @param {number|string} id — ID de la OF a abrir */
    openMo(id) {
        // res_id abre el form directamente; domain+list_view era redundante
        this.action.doAction({
            type: "ir.actions.act_window",
            res_model: "mrp.production",
            res_id: parseInt(id),
            view_mode: "form",
            views: [[false, "form"]],
            target: "current",
        });
    }

    /**
     * Maneja el click en una fila de la tabla de OFs y abre el formulario de esa OF.
     * Obtiene el ID desde el atributo data-mo-id del tr más cercano.
     * @param {MouseEvent} ev - Evento click sobre la fila.
     */
    openMoFromRow(ev) {
        const id = ev.currentTarget.closest("tr").dataset.moId;
        if (id) this.openMo(id);
    }

    // ── Navegación Programaciones ────────────────────────────────────────────

    /** Navega a las solicitudes de programación en estado confirmed (OFs ya creadas). */
    onClickReqActive()     { this._navReq("OFs creadas",              [["state", "=", "confirmed"]]); }

    /** Navega a las solicitudes en estado calculated (con fechas de inicio calculadas). */
    onClickReqCalc()       { this._navReq("Programaciones calculadas", [["state", "=", "calculated"]]); }

    /** Navega a las solicitudes confirmed que tienen al menos una OF marcada para reprogramar. */
    onClickReqReschedule() { this._navReq("Con reprogramación",        [["state", "=", "confirmed"], ["item_ids.production_id.x_reschedule_needed", "=", true]]); }

    /** Navega a todas las solicitudes de programación sin filtro de estado. */
    onClickAllRequests()   { this._navReq("Todas las programaciones",  []); }

    /** Navega a OFs en progreso o completadas (tasa de ejecución). */
    onClickReqExecRate()    { this._navigate("OFs en ejecución o completadas", [["state", "in", ["progress", "done"]]]); }

    /** Navega a OFs confirmadas sin materiales disponibles. */
    onClickReqNoMaterials() { this._navigate("OFs sin materiales", [["state", "=", "confirmed"], ["reservation_state", "!=", "assigned"]]); }

    onClickCmpInProgress() {
        this._navigate("OFs en curso (comparativo)", [
            ["state", "=", "progress"],
            ...this._dateDomain(),
        ]);
    }

    onClickCmpCancelled() {
        this._navigate("OFs canceladas (comparativo)", [
            ["state", "=", "cancel"],
            ...this._dateDomain(),
        ]);
    }

    /**
     * Dominio de OFs equivalente al alcance del comparativo: mismo criterio de
     * fechas que el backend (cmp_mode) sobre el período seleccionado, sin canceladas.
     * @returns {Array} Dominio Odoo.
     */
    _cmpDomain() {
        const mode     = this.state.cmp_mode || 'finish_date';
        const dateFrom = this._toUtcStr(this.state.dateFrom);
        const dateTo   = this._toUtcStr(this.state.dateTo, true);
        const domain   = [["state", "not in", ["cancel"]]];
        if (mode === 'start_date') {
            domain.push(["date_start", ">=", dateFrom], ["date_start", "<=", dateTo]);
        } else if (mode === 'overlap' || mode === 'proportional') {
            domain.push(["date_start", "<=", dateTo], "|",
                        ["date_finished", ">=", dateFrom], ["date_finished", "=", false]);
        } else {
            domain.push(["date_finished", ">=", dateFrom], ["date_finished", "<=", dateTo]);
        }
        const wh = this.state.cmp_wh_ids;
        if (wh && wh.length) {
            domain.push(["picking_type_id.warehouse_id", "in", wh]);
        }
        return domain;
    }

    onClickAllComparison() {
        this._navigate("Producido vs Programado", this._cmpDomain());
    }

    /**
     * Abre las OFs del período para un artículo del comparativo. El producto viaja
     * como faceta de búsqueda (search_default) para que el usuario pueda quitarla
     * y ver todas las OFs del período; el alcance del período queda en el dominio.
     * @param {Object} item - Fila del comparativo (product_id, product).
     */
    openCmpProduct(item) {
        this._navigate(
            `OFs de ${item.product}`,
            this._cmpDomain(),
            { search_default_product_id: item.product_id },
        );
    }

    /**
     * Abre la vista lista/form de mrp.production.request con el dominio indicado.
     * @param {string} name - Título de la ventana de acción.
     * @param {Array} domain - Dominio Odoo para filtrar las solicitudes.
     */
    _navReq(name, domain) {
        this.action.doAction({
            type: "ir.actions.act_window", name,
            res_model: "mrp.production.request", view_mode: "list,form",
            views: [[false, "list"], [false, "form"]],
            domain, target: "current",
        });
    }

    /** @param {number|string} id — ID de la solicitud de programación a abrir */
    openRequest(id) {
        // res_id abre el form directamente; domain+list_view era redundante
        this.action.doAction({
            type: "ir.actions.act_window",
            res_model: "mrp.production.request",
            res_id: parseInt(id),
            view_mode: "form",
            views: [[false, "form"]],
            target: "current",
        });
    }

    /**
     * Maneja el click en una fila de la tabla de solicitudes y abre el formulario.
     * Obtiene el ID desde el atributo data-req-id del tr más cercano.
     * @param {MouseEvent} ev - Evento click sobre la fila.
     */
    openRequestFromRow(ev) {
        const id = ev.currentTarget.closest("tr").dataset.reqId;
        if (id) this.openRequest(id);
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    /**
     * Devuelve la etiqueta legible para el estado de una OF.
     * @param {string} state - Valor del campo state en mrp.production.
     * @returns {string} Etiqueta en español, o el valor original si no está mapeado.
     */
    stateLabel(state) {
        return { confirmed: "Confirmada", progress: "En progreso", to_close: "Por cerrar",
                 done: "Completada", draft: "Borrador" }[state] || state;
    }

    /**
     * Devuelve las clases CSS Bootstrap para el badge del estado de una OF.
     * @param {string} state - Valor del campo state en mrp.production.
     * @returns {string} Clases CSS del badge.
     */
    stateClass(state) {
        return { confirmed: "badge bg-info", progress: "badge bg-primary",
                 to_close: "badge bg-warning text-dark", done: "badge bg-success",
                 draft: "badge bg-secondary" }[state] || "badge bg-secondary";
    }

    /**
     * Devuelve la etiqueta legible para el estado de una solicitud de programación.
     * @param {string} state - Valor del campo state en mrp.production.request.
     * @returns {string} Etiqueta en español, o el valor original si no está mapeado.
     */
    reqStateLabel(state) {
        return { confirmed: "OFs creadas", calculated: "Calculada" }[state] || state;
    }

    /**
     * Devuelve las clases CSS Bootstrap para el badge del estado de una solicitud.
     * @param {string} state - Valor del campo state en mrp.production.request.
     * @returns {string} Clases CSS del badge.
     */
    reqStateClass(state) {
        return { confirmed: "badge bg-success", calculated: "badge bg-info" }[state] || "badge bg-secondary";
    }

    /**
     * Devuelve las clases CSS de color según el porcentaje de cumplimiento.
     * Umbrales: >= 90 → verde, >= 50 → amarillo, < 50 → rojo.
     * @param {number} pct - Porcentaje de cumplimiento (0–100+).
     * @returns {string} Clases CSS Bootstrap de color y peso de fuente.
     */
    pctClass(pct) {
        if (pct === null || pct === undefined) return "text-info fw-semibold";  // sin plan / sobreproducción
        const green = this.state.cmp_kpis.pct_green || 90;
        const warn  = this.state.cmp_kpis.pct_warn  || 50;
        if (pct >= green) return "text-success fw-semibold";
        if (pct >= warn)  return "text-warning fw-semibold";
        return "text-danger fw-semibold";
    }

    /**
     * Aviso del criterio de fechas activo del comparativo (solo overlap/proportional),
     * para que el usuario entienda por qué los números pueden no sumar de forma intuitiva.
     * @returns {string} Texto del badge, o '' si el modo no requiere aviso.
     */
    cmpModeBadge() {
        if (this.state.cmp_mode === 'overlap')
            return "Criterio “Solapamiento completo”: cada OF que cruza el período cuenta entera en el mes. No sumes meses: una OF larga aparece completa en cada uno (doble conteo).";
        if (this.state.cmp_mode === 'proportional')
            return "Criterio “Proporcional por duración”: lo programado se reparte según el tiempo que la OF pasa en el período, y lo producido es lo realmente movido a stock en el período. El % de un mes puede superar 100% o dar bajo.";
        return "";
    }

    /** Etiqueta de la ponderación activa del comparativo (para tooltips). */
    cmpWeightLabel() {
        return {
            qty:        'cantidad (piezas)',
            sale_price: 'valor a precio de venta',
            cost:       'valor a costo',
            wc_hours:   'horas de centro de trabajo',
        }[this.state.cmp_kpis.weight_mode] || 'cantidad';
    }

    /** Formatea una magnitud del comparativo con la unidad de la ponderación
     *  activa: $ para valor, h para horas, sin unidad para cantidad (evita el
     *  rótulo "Pz" cuando el modo mezcla unidades). */
    cmpVal(n) {
        const m = this.state.cmp_kpis.weight_mode;
        if (m === 'sale_price' || m === 'cost') return '$ ' + this.fmt(n);
        if (m === 'wc_hours') return this.fmt(n) + ' h';
        return this.fmt(n);
    }

    /** Aviso de productos excluidos por falta del dato que la ponderación
     *  necesita (precio / costo / ruta). '' si no hay ninguno o el modo es
     *  cantidad. */
    cmpExcludedNote() {
        const k = this.state.cmp_kpis;
        if (!k.excluded || k.weight_mode === 'qty') return '';
        const falta = {
            sale_price: 'sin precio de venta',
            cost:       'sin costo',
            wc_hours:   'sin BoM con operaciones',
        }[k.weight_mode] || 'sin dato';
        return `${k.excluded} producto(s) ${falta}: no aportan al cumplimiento ponderado.`;
    }

    /** Nota breve del criterio activo para anexar a los tooltips del comparativo. */
    _cmpModeNote() {
        if (this.state.cmp_mode === 'proportional')
            return "\nProporcional: programado prorrateado por duración vs. producido real del período (el % puede pasar 100%).";
        if (this.state.cmp_mode === 'overlap')
            return "\nSolapamiento completo: cada OF cuenta entera en el mes que toca (no sumar meses).";
        return "";
    }

    /**
     * Total de registros del dataset activo según la pestaña.
     * Para OFs y requests usa el conteo del servidor (KPI); para comparativo
     * usa la longitud del array local porque es una agregación client-side.
     * @returns {number}
     */
    get activeCount() {
        if (this.state.tab === 'ofs')        return this.state.ofs_kpis.total || 0;
        if (this.state.tab === 'requests')   return this.state.req_kpis.total || 0;
        return this.state.cmp_total;
    }

    /**
     * Número total de páginas calculado a partir de activeCount y pageSize.
     * Devuelve al menos 1 para evitar división por cero en la plantilla.
     * @returns {number}
     */
    get totalPages()  { return Math.max(1, Math.ceil(this.activeCount / this.state.pageSize)); }

    /**
     * Indica si existe una página siguiente disponible.
     * @returns {boolean}
     */
    get hasNextPage() { return this.state.page < this.totalPages; }

    /**
     * Indica si existe una página anterior disponible.
     * @returns {boolean}
     */
    get hasPrevPage() { return this.state.page > 1; }

    /** Avanza a la página siguiente y recarga datos si hay página disponible. */
    nextPage() { if (this.hasNextPage) { this.state.page++; this._loadData(); } }

    /** Retrocede a la página anterior y recarga datos si hay página disponible. */
    prevPage() { if (this.hasPrevPage) { this.state.page--; this._loadData(); } }

    /**
     * Formatea un número entero con separadores de miles en locale es-AR.
     * @param {number} n - Número a formatear.
     * @returns {string} Número formateado (ej. "1.234").
     */
    fmt(n)    { return new Intl.NumberFormat('es-AR').format(n || 0); }
    fmtDate(d) {
        if (!d) return '—';
        const [y, m, day] = d.split('-');
        return `${day}/${m}/${y}`;
    }

    moKpiTooltip(section, key) {
        const f = n => this.fmt(n);
        const pct = (a, b) => b > 0 ? ` (${Math.round(a / b * 100)}%)` : '';
        if (section === 'ofs') {
            const k = this.state.ofs_kpis;
            switch (key) {
                case 'total':
                    return `OFs confirmadas, en progreso o por cerrar con fecha de fin en el período\nEstados incluidos: Confirmada · En progreso · Por cerrar\n→ ${f(k.total)} OFs activas`;
                case 'in_progress':
                    return `OFs cuya producción fue iniciada formalmente en el sistema\nEstados: En progreso · Por cerrar\nOFs en progreso ÷ OFs activas × 100\n→ ${f(k.in_progress)} ÷ ${f(k.total)} × 100 = ${k.total > 0 ? Math.round(k.in_progress / k.total * 100) : 0}%`;
                case 'delayed':
                    return `OFs activas con fecha_fin < hoy\nCondición: scheduled_date_finished < fecha actual y estado activo\nOFs atrasadas ÷ OFs activas × 100\n→ ${f(k.delayed)} ÷ ${f(k.total)} × 100 = ${k.total > 0 ? Math.round(k.delayed / k.total * 100) : 0}%`;
                case 'reschedule':
                    return `OFs con campo "Requiere reprogramación" activado (x_reschedule_needed = Sí)\nSe marca automáticamente por alertas o manualmente\nOFs a reprogramar ÷ OFs activas × 100\n→ ${f(k.reschedule)} ÷ ${f(k.total)} × 100 = ${k.total > 0 ? Math.round(k.reschedule / k.total * 100) : 0}%`;
                case 'done':
                    return `OFs con estado Completada (done) cerradas formalmente en el período\nFecha fin dentro del rango seleccionado\n→ ${f(k.done)} OFs finalizadas`;
                case 'partial':
                    return `OFs con producción completa pendientes de cierre formal en Odoo\nEstado: Por cerrar (to_close) — qty_produced >= product_qty pero sin validación final\n→ ${f(k.partial)} OFs por cerrar`;
            }
        }
        if (section === 'req') {
            const k = this.state.req_kpis;
            switch (key) {
                case 'active':
                    return `Solicitudes de programación confirmadas con OFs generadas\nEstado de la solicitud: Confirmada\n→ ${f(k.active)} solicitudes activas`;
                case 'calculated':
                    return `Solicitudes que pasaron por el cálculo de fechas y capacidad de CTs\nEstado: Calculada\nSolicitudes calculadas ÷ Solicitudes activas × 100\n→ ${f(k.calculated)} ÷ ${f(k.active)} × 100 = ${k.active > 0 ? Math.round(k.calculated / k.active * 100) : 0}%`;
                case 'reschedule':
                    return `Solicitudes con al menos una OF marcada como "requiere reprogramación"\nCampo x_reschedule_needed = Sí en alguna OF asociada\n→ ${f(k.reschedule)} solicitudes`;
                case 'mos_delayed':
                    return `OFs atrasadas (fecha_fin < hoy y estado activo) asociadas a solicitudes activas\n→ ${f(k.mos_delayed)} OFs atrasadas`;
                case 'exec_rate':
                    return `OFs de solicitudes activas con estado En progreso o Completada\n(OFs in_progress + done) ÷ total OFs × 100\n→ ${f(k.exec_running)} ÷ ${f(k.exec_total)} × 100 = ${k.exec_rate}%\nVerde ≥ 70% | Amarillo ≥ 40% | Rojo < 40%`;
                case 'no_materials':
                    return `OFs confirmadas con componentes sin reservar completamente\nCondición: state = confirmed y reservation_state ≠ assigned\n→ ${f(k.no_materials)} OFs sin materiales disponibles`;
            }
        }
        if (section === 'cmp') {
            const k = this.state.cmp_kpis;
            const f2 = n => new Intl.NumberFormat('es-AR', { maximumFractionDigits: 1 }).format(n || 0);
            const w = this.cmpWeightLabel();
            const exc = this.cmpExcludedNote();
            const excLine = exc ? `\n${exc}` : '';
            const v = n => this.cmpVal(n);
            switch (key) {
                case 'planned':
                    return `Programado del período ponderado por ${w}\nSuma de (cantidad planificada × peso) de las OFs del período\n→ ${v(k.planned)} programado${excLine}${this._cmpModeNote()}`;
                case 'produced':
                    return `Producido del período ponderado por ${w}\nSuma de (cantidad producida × peso) de las OFs del período\n→ ${v(k.produced)} producido de ${v(k.planned)} programado${excLine}${this._cmpModeNote()}`;
                case 'pct': {
                    const capNote = k.fill_cap
                        ? '\nCon tope al 100% por producto: la sobreproducción de uno no compensa el faltante de otro.'
                        : '\nSin tope: la sobreproducción se acredita y el cumplimiento puede superar 100%.';
                    if (k.pct === null)
                        return `Se produjo sin cantidad programada en el período (sobreproducción o sin plan)\n→ ${v(k.produced)} producido, 0 programado${capNote}${excLine}${this._cmpModeNote()}`;
                    return `Cumplimiento global ponderado por ${w}\nProducido ÷ Programado × 100 (ponderados)\n→ ${v(k.produced)} ÷ ${v(k.planned)} × 100 = ${k.pct}%\nVerde ≥ ${k.pct_green || 90}% | Amarillo ≥ ${k.pct_warn || 50}% (configurable en Ajustes)${capNote}${excLine}${this._cmpModeNote()}`;
                }
                case 'on_target':
                    return `Productos planificados que alcanzaron el umbral verde de cumplimiento (mix-justo: cada producto cuenta una vez, sin ponderar)\nProductos con producido ÷ programado ≥ ${k.pct_green || 90}% ÷ productos con plan\n→ ${f(k.on_target)} ÷ ${f(k.planned_products)} productos en target`;
                case 'ofs_done':
                    return `OFs con estado Completada (done) cuya fecha de fin cae en el período.\nSe cuenta siempre por fecha de fin, sin importar el criterio de fechas elegido, por eso puede no coincidir con las OFs del comparativo.\n→ ${f(k.ofs_done)} OFs completadas`;
                case 'desvio':
                    return `Diferencia entre lo programado y lo producido, ponderada por ${w}\nProgramado − Producido\n→ ${v(k.planned)} − ${v(k.produced)} = ${v(k.desvio)}${excLine}${this._cmpModeNote()}`;
                case 'ofs_in_progress':
                    return `OFs con estado En progreso dentro del período seleccionado\nCampo: state = progress\n→ ${f(k.ofs_in_progress)} OFs en curso`;
                case 'ofs_cancelled':
                    return `OFs canceladas del período (según el criterio de fechas elegido).\nSolo se cuentan y suman a Programado porque la opción "Cancelada" está activa en Ajustes; su producido es 0, así que bajan el cumplimiento.\nCampo: state = cancel\n→ ${f(k.ofs_cancelled)} OFs canceladas`;
            }
        }
        return '';
    }

    cmpRowTooltip(item) {
        const f = n => new Intl.NumberFormat('es-AR', { maximumFractionDigits: 1 }).format(n || 0);
        if (item.pct === null)
            return `Se produjo sin cantidad programada en el período (sobreproducción o sin plan)\n→ ${f(item.produced_qty)} u producidas, 0 programadas${this._cmpModeNote()}`;
        return `Relación entre producido y programado para este artículo en el período\nProducido ÷ Programado × 100\n→ ${f(item.produced_qty)} ÷ ${f(item.planned_qty)} × 100 = ${item.pct}%\nVerde ≥ ${this.state.cmp_kpis.pct_green || 90}% | Amarillo ≥ ${this.state.cmp_kpis.pct_warn || 50}% (configurable en Ajustes)${this._cmpModeNote()}`;
    }

    /**
     * Formatea un número decimal con exactamente 2 decimales en locale es-AR.
     * @param {number} n - Número a formatear.
     * @returns {string} Número formateado (ej. "1.234,56").
     */
    fmtAmt(n) { return new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n || 0); }

    // ── Ordenamiento ─────────────────────────────────────────────────────────

    /**
     * Maneja el click en el encabezado de una columna sorteable.
     * Lee el atributo data-sort-key del th y delega en sortBy.
     * @param {MouseEvent} ev - Evento click sobre el th.
     */
    onHeaderClick(ev) {
        const sortKey = ev.currentTarget.dataset.sortKey;
        if (sortKey) this.sortBy(sortKey);
    }

    /**
     * Cambia el campo de ordenamiento o invierte la dirección si ya estaba activo.
     * Resetea a la página 1 para no quedar en una página inexistente tras re-sort.
     * @param {string} field - Clave de columna a ordenar (coincide con sortKey de la columna).
     */
    sortBy(field) {
        if (this.state.sortField === field) {
            this.state.sortDir = this.state.sortDir === "asc" ? "desc" : "asc";
        } else {
            this.state.sortField = field;
            this.state.sortDir = "asc";
        }
        this.state.page = 1;
        this._loadData();
    }

    /**
     * Devuelve las clases CSS del ícono de ordenamiento para la columna indicada.
     * Muestra fa-sort neutro si la columna no es la activa, o la flecha direccional si lo es.
     * @param {string} field - Clave de columna a evaluar.
     * @returns {string} Clases Font Awesome para el ícono de sort.
     */
    sortIcon(field) {
        if (this.state.sortField !== field) return "fa fa-sort text-muted ms-1 small";
        return this.state.sortDir === "asc" ? "fa fa-sort-asc ms-1" : "fa fa-sort-desc ms-1";
    }

    // Campos computados en el dict que el backend no puede ordenar en DB
    static _CLIENT_SORT_MO  = new Set(["pending_delivery", "partner"]);
    static _CLIENT_SORT_REQ = new Set(["mos_total", "mos_done", "mos_delayed", "partner"]);

    /**
     * Ordena una lista de filas en el cliente cuando el campo no puede resolverse en BD.
     * Si clientFields es null, aplica siempre el sort client-side (caso comparativo).
     * Si clientFields es un Set, solo ordena si el campo activo está en ese Set;
     * de lo contrario el backend ya devolvió la lista ordenada y no hay que tocarla.
     * Detecta fechas en formato DD/MM/YYYY y las convierte a YYYYMMDD antes de comparar.
     * @param {Array<Object>} list - Filas a ordenar (no muta el array original).
     * @param {Set<string>|null} clientFields - Campos que requieren sort en cliente, o null para forzarlo.
     * @returns {Array<Object>} Nueva copia del array ordenada.
     */
    _sortList(list, clientFields) {
        const { sortField, sortDir } = this.state;
        if (!sortField) return list;
        if (clientFields && !clientFields.has(sortField)) return list;
        const dateRe = /^\d{2}\/\d{2}\/\d{4}$/;
        return [...list].sort((a, b) => {
            let va = a[sortField] ?? "";
            let vb = b[sortField] ?? "";
            if (typeof va === "number" && typeof vb === "number") {
                return sortDir === "asc" ? va - vb : vb - va;
            }
            if (dateRe.test(va) && dateRe.test(vb)) {
                va = va.split("/").reverse().join("");
                vb = vb.split("/").reverse().join("");
            }
            const cmp = String(va).localeCompare(String(vb), "es", { sensitivity: "base" });
            return sortDir === "asc" ? cmp : -cmp;
        });
    }

    /**
     * Lista de OFs ordenada, aplicando sort client-side solo para campos calculados
     * que el backend no puede resolver directamente en la query (pending_delivery, partner).
     * @returns {Array<Object>}
     */
    get sortedMos()        { return this._sortList(this.state.mos,        MoDashboardWidget._CLIENT_SORT_MO); }

    /**
     * Lista de solicitudes de programación ordenada, aplicando sort client-side solo
     * para campos agregados que no existen en la tabla (mos_total, mos_done, etc.).
     * @returns {Array<Object>}
     */
    get sortedRequests()   { return this._sortList(this.state.requests,    MoDashboardWidget._CLIENT_SORT_REQ); }

    /**
     * Lista del comparativo producción vs plan siempre ordenada en cliente,
     * ya que los datos son resultado de una agregación y no tienen orden de BD propio.
     * @returns {Array<Object>}
     */
    get sortedComparison() { return this.state.comparison; }  // server-sorted and paginated
}

registry.category("view_widgets").add("mo_dashboard_widget", {
    component: MoDashboardWidget,
});
