/** @odoo-module **/

/**
 * @widget UnmetDemandWidget
 * @description Análisis de demanda insatisfecha: de los pedidos confirmados en el
 * período, el backlog pendiente (pedido − entregado a la fecha) valuado a precio
 * unitario, agregado por una dimensión conmutable (cliente / producto / familia).
 *
 * Tiene DOS conjuntos de filtros independientes (período · dimensión · PxQ/Real):
 *   - los de arriba afectan SOLO al gráfico (dataset chartData);
 *   - los de la segunda línea afectan el dataset de la tabla (dataset data).
 * Las cards (Demanda / Cumplimiento de demanda / Pendiente) son totales
 * FIJOS del período que llegan del backend en `data.kpis` y no dependen de la
 * dimensión ni de los filtros de la tabla — la dimensión y los filtros solo
 * desagregan el detalle. El Cumplimiento es el despacho físico real del período
 * (puede superar la Demanda) y el Pendiente se topea en 0 POR LÍNEA, así que
 * Demanda ≠ Cumplimiento + Pendiente cuando hay sobre-entrega.
 * La tabla incluye un selector de columnas para armarla a gusto.
 *
 * RPC:
 *   - get_unmet_demand_data(periodFrom, periodTo, dimension, warehouseIds, amountMethod)
 *       → { rows, kpis, config, dimension }
 *
 * Props:
 *   - record: Object (opcional) — registro del dashboard (infra de widgets)
 */

import { Component, useState, onMounted, onPatched, onWillUnmount, useRef, useEffect } from "@odoo/owl";
import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";
import { loadBundle } from "@web/core/assets";
import { PlannerSearchBar } from "./planner_search_bar";
import { applyNumericFilters, buildGroupTabs } from "./planner_table";
import { downloadExcelXml } from "./planner_export";
import { kpiNumClass } from "./forecast_formatters";
import { useColManager } from "./column_manager";

const DIM_LABELS  = { customer: "Cliente", product: "Producto", family: "Familia" };
const DIM_PLURALS = { customer: "Clientes", product: "Productos", family: "Familias" };

// Filtros cruzados: por cada dimensión, el modelo y dominio para el name_search
// del autocompletado (busca en TODO el maestro, no solo el período).
const CROSS_DIMS = {
    customer: { label: "Cliente",  model: "res.partner",       domain: [] },
    product:  { label: "Producto", model: "product.product",   domain: [["sale_ok", "=", true]] },
    family:   { label: "Familia",  model: "product.category",  domain: [] },
};

// Todas las columnas posibles de la tabla (unión de las tres dimensiones). El
// column manager gestiona el ORDEN (drag & drop) y el ancho (resize) sobre este
// conjunto fijo; el getter `columns` filtra por dimensión activa y visibilidad.
// Las etiquetas de name/category/cross_count se sobrescriben dinámicamente.
const UD_ALL_COLS = [
    { key: "name",            label: "Entidad",          width: 150, align: "start",  sortKey: "name",            fixed: true },
    { key: "category",        label: "Categoría",        width: 68,  align: "center", sortKey: "category",        kind: "cat"   },
    { key: "qty_ordered",     label: "Pedido",           width: 76,  align: "end",    sortKey: "qty_ordered",     kind: "num"   },
    { key: "qty_delivered",   label: "Entregado",        width: 82,  align: "end",    sortKey: "qty_delivered",   kind: "num"   },
    { key: "unmet_qty",       label: "Pendiente",        width: 82,  align: "end",    sortKey: "unmet_qty",       kind: "num"   },
    { key: "unmet_amount",    label: "Monto pendiente",  width: 108, align: "end",    sortKey: "unmet_amount",    kind: "money" },
    { key: "fulfillment_pct", label: "% Cumplim.",       width: 78,  align: "end",    sortKey: "fulfillment_pct", kind: "pct"   },
    { key: "pending_age",     label: "Antig. pendiente", width: 92,  align: "end",    sortKey: "pending_age",     kind: "days"  },
    { key: "break_days",      label: "Días quiebre",     width: 90,  align: "end",    sortKey: "break_days",      kind: "days", defaultHidden: true },
    // Columna "Situación" oculta a pedido del usuario (2026-10). No se borra:
    // para reactivarla, descomentar esta línea (toda la lógica rowSituation/
    // deliveryDiagnosis/kind:"situation" sigue presente).
    // { key: "diagnosis",       label: "Situación",        width: 420, align: "start",  sortKey: "diagnosis",       kind: "situation" },
    { key: "affected_orders", label: "# Pedidos",        width: 80,  align: "end",    sortKey: "affected_orders", kind: "num",  defaultHidden: true },
    { key: "cross_count",     label: "# Cruce",          width: 90,  align: "end",    sortKey: "cross_count",     kind: "num",  defaultHidden: true },
];

function toDateStr(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ── Persistencia de filtros (localStorage) ─────────────────────────────────────
// Se guardan los filtros del gráfico y de la tabla/cards para que sobrevivan al
// recargar el panel. La búsqueda de texto, los filtros numéricos y la paginación
// son transitorios y NO se persisten.
const FILTERS_KEY = "_planner_unmet_filters_v1";
const PERSIST_KEYS = [
    "chartDateFrom", "chartDateTo", "chartDimension", "chartAmountMethod",
    "chartMetric", "chartTopN",
    "dateFrom", "dateTo", "dimension", "amountMethod",
    "sortCol", "sortDir", "pageSize", "colsVisible", "showAll", "groupBy",
    "crossFilters", "workedOnly",
];
function loadFilters() {
    try {
        const raw = localStorage.getItem(FILTERS_KEY);
        const s = raw ? JSON.parse(raw) : null;
        return (s && typeof s === "object") ? s : {};
    } catch (e) { return {}; }
}
function saveFilters(state) {
    try {
        const data = {};
        for (const k of PERSIST_KEYS) data[k] = state[k];
        localStorage.setItem(FILTERS_KEY, JSON.stringify(data));
    } catch (e) { /* storage lleno o no disponible: ignorar */ }
}

class UnmetDemandWidget extends Component {
    static template = "odoo_mrp_planner.UnmetDemandWidget";
    static components = { PlannerSearchBar };
    static props = { record: { type: Object, optional: true }, "*": true };

    setup() {
        this.orm      = useService("orm");
        this.action   = useService("action");
        this.chartRef = useRef("chartCanvas");
        this._chart   = null;
        this._chartDrawn = null;   // {data, metric, topN} del último dibujo; evita redibujar en patches ajenos al gráfico
        this.deliveryChartRef = useRef("deliveryChartCanvas");
        this._deliveryChart = null;
        this._deliveryDrawnKey = null;
        this.cols     = useColManager("unmet_demand_v2", UD_ALL_COLS);

        const now   = new Date();
        const first = toDateStr(new Date(now.getFullYear(), now.getMonth(), 1));
        const last  = toDateStr(new Date(now.getFullYear(), now.getMonth() + 1, 0));

        // Filtros persistidos (localStorage): pisan los defaults si existen.
        const saved = loadFilters();
        const pick = (k, dflt) => (saved[k] !== undefined && saved[k] !== null) ? saved[k] : dflt;

        this.state = useState({
            // ── Gráfico (filtros de arriba, independientes) ──
            chartLoading:      true,
            chartError:        null,
            chartDateFrom:     pick("chartDateFrom", first),
            chartDateTo:       pick("chartDateTo", last),
            chartDimension:    pick("chartDimension", "customer"),
            chartAmountMethod: pick("chartAmountMethod", ""),
            chartData:         null,
            chartMetric:       pick("chartMetric", "amount"),   // "amount" | "qty"
            chartTopN:         pick("chartTopN", 20),

            // ── Cards globales + tabla (segunda línea de filtros) ──
            loading:      true,
            loadError:    null,
            dateFrom:     pick("dateFrom", first),
            dateTo:       pick("dateTo", last),
            dimension:    pick("dimension", "customer"),
            amountMethod: pick("amountMethod", ""),
            data:         null,
            productSearch: "",
            numFilters:   [],
            sortCol:      pick("sortCol", "unmet_amount"),
            sortDir:      pick("sortDir", "desc"),
            page:         1,
            pageSize:     pick("pageSize", 50),
            showAll:      pick("showAll", false),   // toggle: todas las entidades vs solo con faltante
            workedOnly:   pick("workedOnly", false), // toggle: solo pedidos trabajados (ya con algo entregado/facturado)
            crossFilters: pick("crossFilters", {}), // {customer|product|family: {id, name}} — filtros cruzados
            familyUniverse: [],                     // ids de familias presentes en el período (acota el cruce por familia)
            groupBy:       pick("groupBy", null),   // null | 'category' — agrupador por pestañas
            selectedGroup: null,                    // pestaña activa del agrupador
            expandedKey:  null,                     // fila expandida (análisis de entregabilidad, solo producto)
            expandData:   {},                       // cache {product_id: análisis} del expand
            expandLoading: false,
            colsVisible:      pick("colsVisible", {}),   // {key: false} = oculta; ausente/true = visible
            colsDropdownOpen: false,
        });

        // Persistir los filtros cada vez que cambia alguno de los relevantes.
        useEffect(
            () => { saveFilters(this.state); },
            () => PERSIST_KEYS.map(k => {
                const v = this.state[k];
                return (v && typeof v === "object") ? JSON.stringify(v) : v;
            }),
        );

        onMounted(async () => {
            try {
                await loadBundle("web.chartjs_lib");
                await Promise.all([this._load(), this._loadChart(), this._loadFamilyUniverse()]);
            } catch (e) {
                if (e.message !== "Component is destroyed") throw e;
            }
        });
        onPatched(() => {
            this._drawDeliveryChart();
            if (this.state.chartLoading || !this.chartRef.el || !this.chartRowsAll.length) return;
            // Solo redibujar si cambió algo que afecta al gráfico (dataset, métrica o Top N).
            // Los patches por filtros/búsqueda/orden/paginación de la tabla se ignoran.
            const d = this._chartDrawn;
            if (d && this._chart
                && d.data === this.state.chartData
                && d.metric === this.state.chartMetric
                && d.topN === this.state.chartTopN) return;
            this._chartDrawn = {
                data:   this.state.chartData,
                metric: this.state.chartMetric,
                topN:   this.state.chartTopN,
            };
            this._drawChart();
        });
        onWillUnmount(() => {
            if (this._chart) { this._chart.destroy(); this._chart = null; }
            if (this._deliveryChart) { this._deliveryChart.destroy(); this._deliveryChart = null; }
            this.cols.cancelResize();
        });
    }

    // ── Carga: tabla + cards ────────────────────────────────────────────────────
    async _load() {
        this.state.loading   = true;
        this.state.loadError = null;
        this.state.page      = 1;
        try {
            this.state.data = await this.orm.call(
                "mrp.planner.dashboard", "get_unmet_demand_data",
                [this.state.dateFrom, this.state.dateTo, this.state.dimension,
                 [], this.state.amountMethod || null, this.state.showAll,
                 this._crossFilterIds(), this.state.workedOnly]);
        } catch (e) {
            console.error("[UnmetDemandWidget] table", e);
            this.state.data      = null;
            this.state.loadError = e?.data?.message || e?.message || String(e);
        } finally {
            this.state.loading = false;
        }
    }

    // ── Carga: gráfico (dataset propio) ─────────────────────────────────────────
    async _loadChart() {
        this.state.chartLoading = true;
        this.state.chartError   = null;
        if (this._chart) { this._chart.destroy(); this._chart = null; }
        try {
            this.state.chartData = await this.orm.call(
                "mrp.planner.dashboard", "get_unmet_demand_data",
                [this.state.chartDateFrom, this.state.chartDateTo, this.state.chartDimension,
                 [], this.state.chartAmountMethod || null, false, null,
                 this.state.workedOnly]);
        } catch (e) {
            console.error("[UnmetDemandWidget] chart", e);
            this.state.chartData  = null;
            this.state.chartError = e?.data?.message || e?.message || String(e);
        } finally {
            this.state.chartLoading = false;
        }
    }

    // ── Carga: universo de familias del período (acota el cruce por familia) ─────
    async _loadFamilyUniverse() {
        try {
            this.state.familyUniverse = await this.orm.call(
                "mrp.planner.dashboard", "get_unmet_family_universe",
                [this.state.dateFrom, this.state.dateTo, this.state.workedOnly]);
        } catch (e) {
            console.error("[UnmetDemandWidget] family universe", e);
            this.state.familyUniverse = [];
        }
    }

    // ── Controles del gráfico ───────────────────────────────────────────────────
    onChartDateFromChange(ev) {
        this.state.chartDateFrom = ev.target.value;
        if (this.state.chartDateFrom > this.state.chartDateTo) this.state.chartDateTo = this.state.chartDateFrom;
        this._loadChart();
    }
    onChartDateToChange(ev) {
        this.state.chartDateTo = ev.target.value;
        if (this.state.chartDateTo < this.state.chartDateFrom) this.state.chartDateFrom = this.state.chartDateTo;
        this._loadChart();
    }
    setChartDimension(d)    { if (this.state.chartDimension !== d)    { this.state.chartDimension = d; this._loadChart(); } }
    setChartAmountMethod(m) { if (this.state.chartAmountMethod !== m) { this.state.chartAmountMethod = m; this._loadChart(); } }
    setChartMetric(m)       { if (this.state.chartMetric !== m)       { this.state.chartMetric = m; } }
    setChartTopN(n)         { if (this.state.chartTopN !== n)         { this.state.chartTopN = n; } }

    // ── Controles de cards + tabla ──────────────────────────────────────────────
    onDateFromChange(ev) {
        this.state.dateFrom = ev.target.value;
        if (this.state.dateFrom > this.state.dateTo) this.state.dateTo = this.state.dateFrom;
        this._load();
        this._loadFamilyUniverse();
    }
    onDateToChange(ev) {
        this.state.dateTo = ev.target.value;
        if (this.state.dateTo < this.state.dateFrom) this.state.dateFrom = this.state.dateTo;
        this._load();
        this._loadFamilyUniverse();
    }
    setDimension(d) {
        if (this.state.dimension === d) return;
        this.state.dimension = d;
        this.state.sortCol = "unmet_amount";
        this.state.sortDir = "desc";
        // El cross-filter de la dimensión que ahora agrupamos deja de tener sentido.
        if (this.state.crossFilters && this.state.crossFilters[d]) {
            const cf = { ...this.state.crossFilters };
            delete cf[d];
            this.state.crossFilters = cf;
        }
        this._load();
    }
    setAmountMethod(m) { if (this.state.amountMethod !== m) { this.state.amountMethod = m; this._load(); } }
    /** Toggle tabla: mostrar todas las entidades del período (footer cuadra con las
     *  cards) o solo las que tienen faltante (defecto, foco en lo insatisfecho). */
    toggleShowAll() { this.state.showAll = !this.state.showAll; this._load(); }
    /** Toggle "solo pedidos trabajados": filtra todo el panel (cards, KPIs, tabla,
     *  gráfico, familias y drills) a los pedidos que ya tienen algo entregado/
     *  facturado (cualquier fecha). El cumplimiento no se mueve (los no trabajados
     *  aportan 0); solo bajan la demanda y el pendiente. Defecto apagado. */
    toggleWorkedOnly() {
        this.state.workedOnly = !this.state.workedOnly;
        this.state.expandedKey = null;   // el detalle expandido depende del modo
        this.state.expandData  = {};      // invalida la cache del expand
        this._load();
        this._loadChart();
        this._loadFamilyUniverse();
    }

    // ── Filtros cruzados (cliente/producto/familia) ─────────────────────────────
    /** Dimensiones cruzables = las tres menos la que se está agrupando (cruzar por
     *  la propia dimensión no aporta: dejaría una sola fila). */
    get activeCrossDims() {
        return ["customer", "product", "family"].filter((d) => d !== this.state.dimension);
    }
    /** Defs para el PlannerSearchBar: [{key, label, model, domain}] de las dims cruzables.
     *  Familia se acota al universo de análisis (categorías presentes en el período),
     *  no a todo el maestro de categorías. */
    get crossDefs() {
        return this.activeCrossDims.map((d) => {
            const def = { key: d, ...CROSS_DIMS[d] };
            if (d === "family") def.domain = [["id", "in", this.state.familyUniverse || []]];
            return def;
        });
    }
    /** Valores activos {dim: {id,name}} de las dims cruzables (para chips de la barra). */
    get crossValues() {
        const out = {};
        for (const d of this.activeCrossDims) {
            if (this.state.crossFilters[d]) out[d] = this.state.crossFilters[d];
        }
        return out;
    }
    /** {dim: {id,name}} → {dim: id} para el RPC (solo los seteados). */
    _crossFilterIds() {
        const out = {};
        for (const [dim, v] of Object.entries(this.state.crossFilters || {})) {
            if (v && v.id) out[dim] = v.id;
        }
        return out;
    }
    setCrossFilter(dim, record) {
        this.state.crossFilters = { ...this.state.crossFilters, [dim]: record };
        this._load();
    }
    clearCrossFilter(dim) {
        const cf = { ...this.state.crossFilters };
        delete cf[dim];
        this.state.crossFilters = cf;
        this._load();
    }

    /** Drill de las cards: abre la lista de líneas del período enfocada según la
     *  card (focus = 'ordered' | 'delivered' | 'pending' | 'value' | 'fulfillment').
     *  Con groupByDimension=true, agrupa por la dimensión activa (card de afectados). */
    async openCardLines(focus, groupByDimension = false) {
        try {
            const action = await this.orm.call(
                "mrp.planner.dashboard", "action_open_unmet_lines",
                [this.state.dateFrom, this.state.dateTo, [], focus,
                 groupByDimension ? this.state.dimension : null,
                 this.state.workedOnly]);
            this.action.doAction(action);
        } catch (e) {
            console.error("[UnmetDemandWidget] drill", e);
        }
    }
    setSearch(text)   { this.state.productSearch = text; this.state.page = 1; }
    addNumFilter(c)   { this.state.numFilters = [...this.state.numFilters, c]; this.state.page = 1; }
    removeNumFilter(i){ this.state.numFilters = this.state.numFilters.filter((_, idx) => idx !== i); this.state.page = 1; }
    setSort(key) {
        if (this.state.sortCol === key) {
            this.state.sortDir = this.state.sortDir === "asc" ? "desc" : "asc";
        } else {
            this.state.sortCol = key;
            this.state.sortDir = key === "name" ? "asc" : "desc";
        }
        this.state.page = 1;
    }

    // ── Selector de columnas ────────────────────────────────────────────────────
    toggleColsDropdown(ev) {
        if (ev) ev.stopPropagation();
        this.state.colsDropdownOpen = !this.state.colsDropdownOpen;
    }
    /** Visibilidad efectiva de una columna opcional: el usuario manda (true/false
     *  explícito guardado); si no la tocó, visible salvo que sea defaultHidden. */
    isColVisible(key) {
        const v = this.state.colsVisible[key];
        if (v === false) return false;
        if (v === true)  return true;
        const col = this.cols.colMap[key];
        return !(col && col.defaultHidden);
    }
    toggleCol(key) {
        this.state.colsVisible = { ...this.state.colsVisible, [key]: !this.isColVisible(key) };
    }

    // ── Config activa ───────────────────────────────────────────────────────────
    _effMethod(stateMethod, dataset) {
        return stateMethod || (dataset && dataset.config && dataset.config.amount_method) || "pxq";
    }
    get effAmountMethod()      { return this._effMethod(this.state.amountMethod, this.state.data); }
    get effChartAmountMethod() { return this._effMethod(this.state.chartAmountMethod, this.state.chartData); }

    get dimensionLabel()      { return DIM_LABELS[this.state.dimension] || "Entidad"; }
    get dimensionPlural()     { return DIM_PLURALS[this.state.dimension] || "Filas"; }
    get chartDimensionLabel() { return DIM_LABELS[this.state.chartDimension] || "Entidad"; }
    get crossLabel()          { return this.state.dimension === "product" ? "# Clientes" : "# Productos"; }
    get categoryLabel()       { return this.state.dimension === "product" ? "Cat. venta" : "Categoría"; }

    /** ¿La columna aplica a la dimensión activa de la tabla? */
    _colApplies(key) {
        if (key === "category") return this.state.dimension !== "family";
        if (key === "break_days" || key === "diagnosis") return this.state.dimension === "product";
        return true;
    }
    /** Etiqueta dinámica (o null para usar la fija de UD_ALL_COLS). */
    _colLabel(key) {
        if (key === "name")        return this.dimensionLabel;
        if (key === "category")    return this.categoryLabel;
        if (key === "cross_count") return this.crossLabel;
        return null;
    }
    _withDynLabel(c) {
        const dyn = this._colLabel(c.key);
        return dyn ? { ...c, label: dyn } : c;
    }
    /** Columnas visibles, en el orden del usuario (drag), filtradas por dimensión
     *  y por el selector; con etiquetas dinámicas. */
    get columns() {
        return this.cols.visibleCols()
            .filter(c => this._colApplies(c.key))
            .filter(c => c.fixed || this.isColVisible(c.key))
            .map(c => this._withDynLabel(c));
    }
    /** Columnas opcionales aplicables (para el dropdown del selector). */
    get optionalColumns() {
        return this.cols.visibleCols()
            .filter(c => !c.fixed && this._colApplies(c.key))
            .map(c => this._withDynLabel(c));
    }
    /** Clic en encabezado: ordena por su sortKey (data-sort-key del th). */
    onHeaderClick(ev) {
        const sk = ev.currentTarget.dataset.sortKey;
        if (sk) this.setSort(sk);
    }

    get numColOptions() {
        return this.columns
            .filter(c => c.kind && c.kind !== "chip" && c.kind !== "cat")
            .map(c => ({ key: c.key, label: c.label }));
    }

    // ── Filas / KPIs (dataset de la tabla) ──────────────────────────────────────
    get baseRows() { return (this.state.data && this.state.data.rows) || []; }

    /** Filas tras búsqueda + filtros numéricos (sin agrupar, ordenar ni paginar). */
    get baseFilteredRows() {
        let rows = this.baseRows;
        const q = this.state.productSearch.toLowerCase();
        if (q) rows = rows.filter(r => (r.name || "").toLowerCase().includes(q));
        return applyNumericFilters(rows, this.state.numFilters, (r, k) => {
            const v = r[k];
            return (v === null || v === undefined) ? null : v;
        });
    }
    /** Filas tras aplicar también la pestaña activa del agrupador. */
    get filteredRows() {
        let rows = this.baseFilteredRows;
        if (this.groupBy) {
            const groups = this.allGroupsForTabs || [];
            const sel = (groups.some(g => g.key === this.state.selectedGroup))
                ? this.state.selectedGroup
                : (groups.length ? groups[0].key : null);
            if (sel !== null) rows = rows.filter(r => (r.category || "—") === sel);
        }
        return rows;
    }

    // ── Agrupador por pestañas (categoría de venta; solo dimensiones con category) ──
    /** ¿El agrupador aplica a la dimensión activa? (familia no tiene categoría) */
    get canGroup()  { return this.state.dimension !== "family"; }
    get groupBy()   { return this.canGroup ? this.state.groupBy : null; }
    /** Opciones del agrupador para la search bar. */
    get groupByDefs() {
        return this.canGroup ? [{ key: "category", label: this.categoryLabel }] : [];
    }
    setGroupBy(key) {
        this.state.groupBy = key || null;
        this.state.selectedGroup = null;
        this.state.page = 1;
    }
    setGroup(key) { this.state.selectedGroup = key; this.state.page = 1; }
    /** Pestañas: un grupo por categoría, con conteo, sobre el conjunto filtrado. */
    get allGroupsForTabs() {
        if (!this.groupBy) return null;
        return buildGroupTabs(this.baseFilteredRows,
            r => r.category || "—",
            { labelFn: k => (k === "—" ? "Sin categoría" : k) });
    }

    /** Filas filtradas y ordenadas (todas, sin paginar). La fila residual
     *  "Sin pedido en el período / otros" (is_residual, solo vista cliente) queda
     *  SIEMPRE al final, sin importar el orden elegido: no es una entidad más. */
    get pagedRowsAll() {
        const all = this.filteredRows;
        const residual = all.filter(r => r.is_residual);
        const rows = all.filter(r => !r.is_residual);
        const col  = this.state.sortCol;
        const dir  = this.state.sortDir === "asc" ? 1 : -1;
        rows.sort((a, b) => {
            let va = a[col], vb = b[col];
            if (typeof va === "string") {
                if (!va && vb) return dir;
                if (va && !vb) return -dir;
                return dir * va.localeCompare(vb, "es", { sensitivity: "base" });
            }
            va = va ?? -Infinity; vb = vb ?? -Infinity;
            return dir * (va - vb);
        });
        return residual.length ? [...rows, ...residual] : rows;
    }
    get pagedRows() {
        const start = (this.state.page - 1) * this.state.pageSize;
        return this.pagedRowsAll.slice(start, start + this.state.pageSize);
    }
    get totalPages()  { return Math.max(1, Math.ceil(this.pagedRowsAll.length / this.state.pageSize)); }
    get hasNextPage() { return this.state.page < this.totalPages; }
    get hasPrevPage() { return this.state.page > 1; }
    nextPage() { if (this.hasNextPage) this.state.page++; }
    prevPage() { if (this.hasPrevPage) this.state.page--; }

    /** Suma de un conjunto de filas (para el pie de tabla y los subtotales de grupo). */
    _sumRows(rows) {
        const sum = k => rows.reduce((s, r) => s + (r[k] || 0), 0);
        const ordered   = sum("qty_ordered");
        const delivered = sum("qty_delivered");
        const unmet     = sum("unmet_qty");
        return {
            count:           rows.length,
            qty_ordered:     ordered,
            qty_delivered:   delivered,
            unmet_qty:       unmet,
            unmet_amount:    sum("unmet_amount"),
            affected_orders: sum("affected_orders"),
            fulfillment_pct: ordered > 0 ? delivered / ordered * 100 : null,
            unmet_pct:       ordered > 0 ? unmet / ordered * 100 : null,
        };
    }
    /** Totales de la tabla, sobre TODAS las filas filtradas (no solo la página). */
    get totals() { return this._sumRows(this.filteredRows); }

    /** Texto de la celda de totales de una columna, dado un objeto de sumas. */
    _totalText(t, col) {
        switch (col.key) {
            case "qty_ordered":
            case "qty_delivered":
            case "unmet_qty":       return this.fmt(t[col.key]);
            case "unmet_amount":    return this.fmtMoney(t.unmet_amount);
            case "affected_orders": return this.fmt(t.affected_orders);
            case "fulfillment_pct": return this.fmtPct(t.fulfillment_pct);
            case "unmet_pct":       return this.fmtPct(t.unmet_pct);
            default:                return "";   // categoría, antigüedad, quiebre, diagnóstico, # cruce: no se totalizan
        }
    }
    footerText(col) { return this._totalText(this.totals, col); }

    // ── Análisis de entregabilidad (expandir fila, solo producto) ────────────────
    /** ¿Se puede expandir la fila para ver el análisis histórico? (solo producto) */
    get canExpand() { return this.state.dimension === "product"; }
    /** Abre el pedido de venta (hipervínculo desde el detalle por pedido). */
    openOrder(orderId) {
        if (!orderId) return;
        this.action.doAction({
            type: "ir.actions.act_window",
            res_model: "sale.order",
            res_id: orderId,
            views: [[false, "form"]],
            target: "current",
        });
    }
    /** Expandir/colapsar una fila; al expandir carga el análisis on-demand. */
    async toggleExpand(row) {
        if (!this.canExpand) return;
        if (this.state.expandedKey === row.key) { this.state.expandedKey = null; return; }
        this.state.expandedKey = row.key;
        if (this.state.expandData[row.key] === undefined) {
            this.state.expandLoading = true;
            try {
                const res = await this.orm.call(
                    "mrp.planner.dashboard", "get_unmet_delivery_analysis",
                    [row.key, this.state.dateFrom, this.state.dateTo,
                     this.state.workedOnly]);
                this.state.expandData = { ...this.state.expandData, [row.key]: res };
            } catch (e) {
                console.error("[UnmetDemandWidget] delivery analysis", e);
                this.state.expandData = { ...this.state.expandData, [row.key]: { error: true } };
            } finally {
                this.state.expandLoading = false;
            }
        }
    }
    /** Etiqueta + clases/estilos (badge, texto, barra, alert, ícono, chip) del diagnóstico. */
    deliveryDiagnosis(diag) {
        const map = {
            fulfillment: { label: "Falla de entrega", cls: "bg-info text-dark",        text: "text-info",    bar: "bg-info",      alert: "alert-info",      icon: "fa-dolly",                 chip: "background:#cff4fc; color:#055160;", color: "#0dcaf0" },
            shortage:    { label: "Falta de stock", cls: "bg-danger text-white",       text: "text-danger",  bar: "bg-danger",    alert: "alert-danger",    icon: "fa-exclamation-triangle",  chip: "background:#f8d7da; color:#842029;", color: "#dc3545" },
            mixed:       { label: "Mixto",          cls: "bg-warning text-dark",       text: "text-warning", bar: "bg-warning",   alert: "alert-warning",   icon: "fa-adjust",                chip: "background:#fff3cd; color:#664d03;", color: "#ffc107" },
            na:          { label: "Sin datos",      cls: "bg-light text-muted border", text: "text-muted",   bar: "bg-secondary", alert: "alert-secondary", icon: "fa-question-circle",       chip: "background:#e9ecef; color:#6c757d;", color: "#6c757d" },
        };
        return map[diag] || map.na;
    }
    /** Frase del panel: clara y concisa, con la conclusión y qué hacer. */
    deliveryNarrative(a) {
        if (!a || a.index_pct === null || a.index_pct === undefined) return "";
        const x = Math.round(a.days_stock);
        const y = Math.round(a.days_pending);
        switch (a.diagnosis) {
            case "shortage":
                return `Estos pedidos esperan hace ${y} días. Casi nunca hubo mercadería para entregar (solo ${x} días). El faltante es por falta de stock: hay que comprar o fabricar.`;
            case "fulfillment":
                return `Estos pedidos esperan hace ${y} días. Hubo mercadería para entregar casi siempre (${x} de esos días) y no se entregó. El problema no es el stock: revisá la entrega (asignación, logística o prioridades).`;
            case "mixed":
                return `Estos pedidos esperan hace ${y} días. Hubo mercadería para entregar ${x} de esos días. Por momentos faltó stock y por momentos hubo sin entregar.`;
            default:
                return `Estos pedidos esperan hace ${y} días. Hubo mercadería para entregar ${x} de esos días.`;
        }
    }
    /** Frase de la columna "Situación", explícita. */
    rowSituation(row) {
        const dg = this.deliveryDiagnosis(row.diagnosis);
        if (this.state.dimension !== "product" || !row.diagnosis || row.diagnosis === "na") {
            return { na: true, text: "—", cls: "text-muted", chip: dg.chip, icon: dg.icon, label: dg.label };
        }
        const x = Math.round(row.deliv_days || 0);
        const y = Math.round(row.pend_days || 0);
        const text = {
            shortage:    `Estos productos esperan hace ${y} días y casi nunca hubo mercadería para entregar (solo ${x} de esos días). El faltante es por falta de stock: hay que comprar o fabricar.`,
            fulfillment: `Estos productos esperan hace ${y} días y hubo stock disponible para entregar casi siempre (${x} de esos días), pero igual no se entregó.`,
            mixed:       `Estos productos esperan hace ${y} días y hubo mercadería para entregar ${x} de esos días. Por momentos faltó stock y por momentos hubo mercadería sin entregar.`,
        }[row.diagnosis] || `Estos productos esperan hace ${y} días y hubo mercadería para entregar ${x} de esos días.`;
        return { na: false, label: dg.label, text, chip: dg.chip, icon: dg.icon };
    }
    /** Tooltip de la columna Situación: aclara qué cuenta como "hubo stock". */
    rowSituationTooltip(row) {
        if (this.state.dimension !== "product" || !row.diagnosis || row.diagnosis === "na") return "";
        return 'Un día cuenta como "con stock" si había al menos 1 pieza, aunque no alcanzara para todo el pedido.';
    }

    /**
     * KPIs de los cards: TODOS son totales del período que vienen del backend.
     * No dependen de la dimensión (cliente/producto/familia) ni de los filtros de
     * la tabla — esos solo desagregan el detalle, no mueven los cards. Cierran
     * entre sí: Pedido = Entregado + Pendiente, y coinciden con la suma del drill
     * "Ver" de cada card.
     */
    get kpis() {
        const k = (this.state.data && this.state.data.kpis) || {};
        return {
            total_unmet_amount: k.total_unmet_amount ?? null,
            total_unmet_qty:    k.total_unmet_qty ?? null,
            total_ordered:      k.total_ordered ?? null,
            total_delivered:    k.total_delivered ?? null,
            fulfillment_pct:    k.fulfillment_pct ?? null,
            total_rows:         k.total_rows ?? 0,
        };
    }

    // ── Gráfico (dataset propio) ────────────────────────────────────────────────
    get chartRowsAll() { return (this.state.chartData && this.state.chartData.rows) || []; }

    /** Mini-gráfico del inline: curva de stock durante la espera vs nivel pendiente. */
    _drawDeliveryChart() {
        const canvas = this.deliveryChartRef.el;
        const a = this.state.expandData[this.state.expandedKey];
        // Sin canvas, sin datos, o ya dibujado para esta fila: nada que hacer.
        if (!canvas || !a || !a.curve || !a.curve.length) {
            if (!canvas && this._deliveryChart) { this._deliveryChart.destroy(); this._deliveryChart = null; this._deliveryDrawnKey = null; }
            return;
        }
        if (this._deliveryDrawnKey === this.state.expandedKey && this._deliveryChart) return;
        const ChartJs = globalThis.Chart;
        if (!ChartJs) return;
        if (this._deliveryChart) { this._deliveryChart.destroy(); this._deliveryChart = null; }
        this._deliveryDrawnKey = this.state.expandedKey;

        const dg = this.deliveryDiagnosis(a.diagnosis);
        const stock = a.curve.map(p => ({ x: p[0], y: p[1] }));
        // Pendiente acumulado (escalón ascendente); si no vino, cae a la recta al total.
        const pend = (a.pend_curve && a.pend_curve.length)
            ? a.pend_curve.map(p => ({ x: p[0], y: p[1] }))
            : [{ x: a.curve[0][0], y: a.total_pending }, { x: a.curve.at(-1)[0], y: a.total_pending }];
        this._deliveryChart = new ChartJs(canvas, {
            type: "line",
            data: {
                datasets: [
                    { label: "Stock", data: stock, stepped: true, borderColor: dg.color,
                      backgroundColor: dg.color + "22", fill: true, pointRadius: 0, borderWidth: 2 },
                    { label: "Pendiente", data: pend, stepped: true, borderColor: "#adb5bd", borderDash: [5, 4],
                      pointRadius: 0, borderWidth: 1.5, fill: false },
                ],
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                scales: {
                    x: { type: "linear", ticks: { font: { size: 9 }, maxRotation: 0, maxTicksLimit: 5,
                             callback: v => new Date(v).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit" }) },
                         grid: { display: false } },
                    y: { beginAtZero: true, ticks: { font: { size: 9 } }, grid: { color: "rgba(0,0,0,0.05)" } },
                },
                plugins: {
                    legend: { display: true, labels: { boxWidth: 10, font: { size: 9 } } },
                    tooltip: { callbacks: {
                        title: items => items.length ? new Date(items[0].parsed.x).toLocaleDateString("es-AR") : "",
                        label: c => `${c.dataset.label}: ${this.fmt(c.parsed.y)}` } },
                },
            },
        });
    }

    _drawChart() {
        const canvas = this.chartRef.el;
        if (!canvas) return;
        const ChartJs = globalThis.Chart;
        if (!ChartJs) return;
        if (this._chart) { this._chart.destroy(); this._chart = null; }

        const isAmt  = this.state.chartMetric === "amount";
        const field  = isAmt ? "unmet_amount" : "unmet_qty";
        const rows   = [...this.chartRowsAll]
            .sort((a, b) => (b[field] || 0) - (a[field] || 0))
            .slice(0, this.state.chartTopN);
        // En modo producto, el eje X muestra solo la referencia interna (queda
        // corto); el tooltip sigue mostrando el nombre completo. Fallback al nombre
        // si el producto no tiene referencia.
        const axisOf = r => (this.state.chartDimension === "product" && r.code) ? r.code : r.name;
        const labels = rows.map(r => { const s = axisOf(r); return s.length > 22 ? s.slice(0, 20) + "…" : s; });
        const data   = rows.map(r => r[field]);
        const colors = rows.map(r => {
            const p = r.unmet_pct || 0;
            if (p >= 50) return "rgba(220, 53, 69, 0.85)";
            if (p >= 20) return "rgba(255, 193, 7, 0.85)";
            return "rgba(13, 110, 253, 0.80)";
        });
        const fmt = isAmt
            ? v => "$ " + new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 }).format(v)
            : v => new Intl.NumberFormat("es-AR", { maximumFractionDigits: 1 }).format(v) + " u.";

        this._chart = new ChartJs(canvas, {
            type: "bar",
            data: {
                labels,
                datasets: [{
                    label: isAmt ? "Monto pendiente" : "Pendiente (u.)",
                    data, backgroundColor: colors, borderRadius: 3,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            title: items => rows[items[0].dataIndex].name,
                            label: ctx => fmt(ctx.raw),
                            afterLabel: ctx => {
                                const r = rows[ctx.dataIndex];
                                return `Insatisf.: ${r.unmet_pct != null ? r.unmet_pct + "%" : "—"}`;
                            },
                        },
                    },
                },
                scales: {
                    x: { grid: { display: false }, ticks: { font: { size: 10 }, maxRotation: 45 } },
                    y: { beginAtZero: true, grid: { color: "rgba(0,0,0,0.06)" }, ticks: { font: { size: 10 } } },
                },
            },
        });
    }

    // ── Formateo ────────────────────────────────────────────────────────────────
    fmt(n)      { return (n === null || n === undefined) ? "—" : new Intl.NumberFormat("es-AR", { maximumFractionDigits: 1 }).format(n); }
    fmtMoney(n) { return (n === null || n === undefined) ? "—" : "$ " + new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 }).format(n); }
    fmtPct(n)   { return (n === null || n === undefined) ? "—" : new Intl.NumberFormat("es-AR", { maximumFractionDigits: 1 }).format(n) + "%"; }
    kpiNumClass(text) { return kpiNumClass(text); }
    cellText(row, col) {
        if (col.kind === "money") return this.fmtMoney(row[col.key]);
        if (col.kind === "pct")   return this.fmtPct(row[col.key]);
        if (col.kind === "days")  {
            const v = row[col.key];
            return (v === null || v === undefined) ? "—" : this.fmt(v) + " d";
        }
        if (col.kind === "num")   return this.fmt(row[col.key]);
        return row[col.key];
    }

    /** Color del badge de categoría A–E (misma paleta que el análisis de clientes). */
    catColor(name) {
        const map = { A: "#198754", B: "#0d6efd", C: "#ffc107", D: "#6c757d", E: "#c8d2dc" };
        return map[name] || "#6c757d";
    }

    sortIcon(key) {
        if (this.state.sortCol !== key) return "fa fa-sort ms-1 text-muted";
        return this.state.sortDir === "asc" ? "fa fa-sort-asc ms-1" : "fa fa-sort-desc ms-1";
    }

    // ── Semáforos ─────────────────────────────────────────────────────────────
    fulfillClass(pct) {
        if (pct === null || pct === undefined) return "";
        if (pct >= 90) return "text-success";
        if (pct >= 70) return "text-warning";
        return "text-danger";
    }
    unmetSeverityClass(pct) {
        if (pct === null || pct === undefined) return "";
        if (pct >= 50) return "text-danger fw-semibold";
        if (pct >= 20) return "text-warning";
        return "text-muted";
    }

    // ── Tooltips (mismo formato que los demás paneles) ──────────────────────────
    amountNote() {
        const m = this.effAmountMethod === "real"
            ? "Real (precio efectivo con descuentos)"
            : "PxQ (precio de lista × cantidad)";
        return `\nValorización: ${m}`;
    }

    kpiTooltip(key) {
        const k = this.kpis;
        const m = v => this.fmtMoney(v);
        const f = v => this.fmt(v);
        const p = v => this.fmtPct(v);
        const dp = this.dimensionPlural.toLowerCase();
        switch (key) {
            case "total_unmet_amount":
                return `Valorización del pendiente del período\nCantidad pendiente × precio unitario\n→ ${m(k.total_unmet_amount)}` + this.amountNote();
            case "total_unmet_qty":
                return `Pendiente del período: suma del faltante POR LÍNEA, cada una topeada en 0 (pedido − entregado de la línea; una sobre-entrega no compensa el faltante de otra)\n→ ${f(k.total_unmet_qty)} u.\nSe desagrega por cliente/producto/familia en la tabla.`;
            case "fulfillment_pct":
                return `Tasa de cumplimiento del período\nCumplimiento de demanda ÷ Demanda × 100\n→ ${f(k.total_delivered)} ÷ ${f(k.total_ordered)} = ${p(k.fulfillment_pct)}\nPuede pasar de 100 % cuando el despacho supera lo pedido. Total del período; no depende de la dimensión ni de los filtros de la tabla.`;
            case "total_ordered":
                return `Demanda del período: unidades pedidas en pedidos de venta confirmados\n→ ${f(k.total_ordered)} u.\nTotal del período; no depende de la dimensión ni de los filtros de la tabla.`;
            case "total_delivered":
                return `Cumplimiento de demanda del período: despacho físico real a cliente por fecha de salida, repartido entre las líneas de pedido del producto. Sale de la salida física —no del campo de la línea—, así que incluye salidas cuyo pedido fue borrado y puede superar la demanda. Misma fuente que el Panel de ventas y el gráfico de ventas por producto\n→ ${f(k.total_delivered)} u.\nTotal del período; no depende de la dimensión ni de los filtros de la tabla.`;
            case "total_rows":
                return `${this.dimensionPlural} con al menos una unidad pendiente en el período\n→ ${f(k.total_rows)}`;
            default:
                return "";
        }
    }

    colTitle(col) {
        const crossTip = this.state.dimension === "product"
            ? "Clientes distintos con faltante de este producto."
            : "Productos distintos con faltante.";
        const base = {
            name:            `${this.dimensionLabel}. Clic para ordenar.`,
            category:        this.state.dimension === "product"
                ? "Categoría de venta A–E del producto (x_sale_category)."
                : "Categoría del cliente A–E. Con clientes unificados por casa matriz, la de la matriz.",
            qty_ordered:     "Unidades pedidas en el período (suma de las líneas).",
            qty_delivered:   "Unidades entregadas a la fecha de los pedidos del período (cualquier fecha de entrega).",
            unmet_qty:       "Backlog pendiente: pedido − entregado (suma por línea, solo faltantes).",
            unmet_amount:    "Monto del backlog pendiente: cantidad pendiente × precio unitario.",
            fulfillment_pct: "Tasa de cumplimiento: entregado ÷ pedido × 100.",
            unmet_pct:       "Insatisfacción: pendiente ÷ pedido × 100. Cuánto de lo pedido quedó sin entregar.",
            pending_age:     "Antigüedad del pendiente: días que lleva esperando lo que no se entregó. El método (ponderado por cantidad o pedido más antiguo) se elige en Ajustes. El tooltip muestra ambos.",
            break_days:      "Días en quiebre: hace cuántos días el stock está bajo el mínimo (solo productos en quiebre con mínimo configurado). '—' = sin quiebre.",
            diagnosis:       "Situación: de los días que los pedidos llevan pendientes, en cuántos hubo stock suficiente para entregarlos. Expandí la fila para ver el detalle por pedido.",
            affected_orders: "Pedidos distintos del período con al menos una unidad pendiente.",
            cross_count:     crossTip,
        }[col.key] || "";
        if (col.key === "unmet_amount") return base + this.amountNote();
        return base;
    }

    cellTooltip(col, row) {
        const m = v => this.fmtMoney(v);
        const f = v => this.fmt(v);
        const p = v => this.fmtPct(v);
        switch (col.key) {
            case "name":
                return row.name;
            case "unmet_qty":
                return `${row.name}\nPedido − entregado\n→ ${f(row.qty_ordered)} − ${f(row.qty_delivered)} = ${f(row.unmet_qty)} u.`;
            case "unmet_amount":
                return `${row.name}\nPendiente × precio unitario\n→ ${f(row.unmet_qty)} u. = ${m(row.unmet_amount)}` + this.amountNote();
            case "fulfillment_pct":
                return `${row.name}\nEntregado ÷ Pedido × 100\n→ ${f(row.qty_delivered)} ÷ ${f(row.qty_ordered)} = ${p(row.fulfillment_pct)}`;
            case "unmet_pct":
                return `${row.name}\nPendiente ÷ Pedido × 100\n→ ${f(row.unmet_qty)} ÷ ${f(row.qty_ordered)} = ${p(row.unmet_pct)}`;
            case "affected_orders":
                return `${row.name}\n${f(row.affected_orders)} pedido(s) del período con faltante`;
            case "cross_count":
                return `${row.name}\n${f(row.cross_count)} ${this.state.dimension === "product" ? "cliente(s)" : "producto(s)"} con faltante`;
            case "pending_age":
                return `${row.name}\nAntigüedad del pendiente (días que lleva esperando lo no entregado)\nPonderada por cantidad: ${f(row.pending_age_weighted)} d — la unidad pendiente promedio\nPedido más antiguo: ${f(row.pending_age_oldest)} d`;
            case "break_days":
                return row.break_days == null
                    ? `${row.name}\nSin quiebre de stock (no está bajo el mínimo, o no tiene mínimo configurado)`
                    : `${row.name}\nDías bajo el punto de reorden (mínimo)\n→ ${f(row.break_days)} d en quiebre`;
            case "diagnosis":
                return `${row.name}\n${this.rowSituationTooltip(row)}`;
            default:
                return `${row.name}\n${this.cellText(row, col)}`;
        }
    }

    // ── Export ──────────────────────────────────────────────────────────────────
    exportToExcel() {
        const cols = this.columns;
        downloadExcelXml({
            filename: `demanda_insatisfecha_${this.state.dateFrom}_${this.state.dateTo}.xls`,
            sheet:    "Demanda insatisfecha",
            headers:  cols.map(c => c.label),
            rows:     this.pagedRowsAll,
            cell:     row => cols.map(c => {
                if (c.kind === "situation") return this.rowSituation(row).text;
                const v = row[c.key];
                if (v === null || v === undefined || v === "") return "";
                if (c.kind === "pct")  return v + "%";
                if (c.kind === "days") return v + " d";
                return v;
            }),
        });
    }
}

registry.category("view_widgets").add("unmet_demand_widget", {
    component: UnmetDemandWidget,
});
