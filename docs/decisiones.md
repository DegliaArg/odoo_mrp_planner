# Decisiones pendientes — Cálculos ABC y Comparativo Producido vs Programado

Este documento reúne los puntos que **no son bugs claros** sino decisiones de criterio de
negocio. Cada uno describe cómo funciona hoy, por qué está en duda, las opciones y una
recomendación. Al final hay un registro de lo que **ya se corrigió**.

> Convención de severidad:
> - 🔴 **Bug** = da un resultado incorrecto → ya corregido (ver final).
> - 🟠 **Inconsistencia** = técnicamente no rompe, pero puede confundir o sesgar → decidir.
> - 🟡 **Menor** = impacto chico, mejora opcional.

---

## A) Clasificación ABC de clientes y proveedores

### A1 🟠 "Pareto invertido" en realidad reparte por posición, no por participación
- **Dónde:** `models/mrp_abc_helpers.py` → `_assign_abc_pareto_lower` (líneas 64-92).
- **Afecta a:** ABC de proveedores por **variación de precio** y por **devoluciones**.
- **Hoy:** ordena de mejor a peor y asigna las letras por **posición** en la fila
  (el 20% de proveedores = A, el siguiente 30% = B, etc.). Es una cuartilización por
  cantidad de proveedores, **no** un Pareto por participación acumulada.
- **Consecuencia:** las cuotas son fijas. Aunque todos los proveedores tengan una
  variación de precio excelente y casi idéntica, el peor 5% igual cae en E. La etiqueta
  "Pareto invertido" en Ajustes es engañosa.
- **Opciones:**
  1. **Dejarlo así** pero renombrar la etiqueta a algo como "Ranking por percentil"
     (recomendado si te sirve repartir parejo).
  2. Convertirlo en un Pareto real invertido (por participación) — más complejo y no
     siempre tiene sentido para métricas sin un "total" natural (ej. variación de precio).
  3. Usar cortes por **umbral absoluto** configurable (ej. A = variación < 5%, B < 10%…),
     más interpretable para el usuario.
- **Recomendación:** Opción 1 (renombrar) salvo que quieras cortes absolutos (Opción 3),
  que sería lo más claro para el negocio.

### A2 🟠 "% de entrega a tiempo" penaliza entregas sin fecha planificada
- **Dónde:** `models/mrp_partner_category.py` → `abc_delivery_pct` (líneas ~342-363) y el
  combinado (líneas ~461-476).
- **Hoy:** el denominador cuenta **todas** las recepciones; una recepción sin
  `scheduled_date` o sin `date_done` se cuenta como "llegó tarde".
- **Consecuencia:** un proveedor puede quedar mal clasificado por datos faltantes que no
  son culpa suya.
- **Opciones:**
  1. Excluir del cálculo las recepciones sin fecha (solo medir las que sí tienen fecha).
  2. Dejarlo (asumir "sin fecha = incumplimiento").
- **Recomendación:** Opción 1 (excluir las sin fecha del denominador).

### A3 🟠 Variación de precio se compara contra el costo/lista ACTUAL, no el histórico
- **Dónde:** `models/mrp_partner_category.py` → `abc_price_var` (líneas ~365-416).
- **Hoy:** compara el precio de cada línea de OC contra el `standard_price` (o el precio
  de `supplierinfo`) **de hoy**. Una OC de hace 11 meses se mide contra el costo de hoy.
- **Consecuencia:** si el costo de referencia cambió durante el período, la "variación"
  se infla o desinfla artificialmente.
- **Opciones:**
  1. Dejarlo (simple, aceptable si los costos son estables).
  2. Usar una referencia histórica por fecha (más preciso, bastante más complejo).
- **Recomendación:** Opción 1 salvo que tus costos se muevan mucho en el año.

### A4 🟡 El período de "N meses" se calcula como N × 30 días
- **Dónde:** `models/mrp_partner_category.py` (líneas ~275, 548) y ventas (línea ~74).
- **Hoy:** `inicio = hoy − meses × 30`. 12 meses = 360 días, no 365.
- **Consecuencia:** el "último año" pierde ~5 días. Sesgo sistemático mínimo.
- **Opciones:** usar `dateutil.relativedelta(months=…)` para meses calendario exactos, o
  dejarlo.
- **Recomendación:** cambio menor y barato; hacerlo si buscamos precisión, no urgente.

### A5 🟡 Filtro de fecha sin límite superior (proveedores/clientes)
- **Dónde:** `models/mrp_partner_category.py` (varios `read_group`/`search`).
- **Hoy:** filtran `date_order >= inicio` **sin** `<= fin`. En ventas sí se acota arriba.
- **Consecuencia:** si hay OCs/SOs con fecha futura (programadas), entran al cálculo.
  Inconsistente entre secciones.
- **Opciones:** agregar `<= hoy` para uniformar, o dejarlo si querés incluir lo futuro.
- **Recomendación:** agregar el límite superior por consistencia.

### A6 🟡 RFM usa cortes fijos en el código, no los configurables
- **Dónde:** `models/mrp_partner_category.py` (líneas ~315-317, 334-338 y equivalentes de
  clientes) y `models/const.py` (`RFM_RECENCY_*`).
- **Hoy:** los cortes de Recencia (30/90 días), Frecuencia (>10 / ≥3) y del score total
  (8/6/4/3) están hardcodeados; no se leen de Ajustes como sí ocurre con los umbrales
  Pareto.
- **Consecuencia:** el usuario no puede afinar el RFM desde la configuración.
- **Opciones:** exponerlos como campos de configuración, o dejarlos fijos y documentarlos.
- **Recomendación:** documentarlos ahora; hacerlos configurables solo si te lo piden.

### A7 🟡 Uso de `sudo()` inconsistente entre modelos
- **Dónde:** `models/mrp_partner_category.py` (varios).
- **Hoy:** algunos modelos se leen con `sudo()` (para no recortar por permisos) y otros no
  (`purchase.order`, `stock.picking`, `stock.move`, `sale.order`).
- **Consecuencia:** si el usuario que corre la acción manual tiene reglas de registro
  (ej. multicompañía) restrictivas, el conteo puede quedar incompleto y sesgar la
  clasificación. El cron suele correr como superusuario y no sufre esto.
- **Opciones:** unificar el criterio de `sudo()` en todos los modelos del cálculo.
- **Recomendación:** unificar (usar `sudo()` en todos, ya que es un cálculo global de
  clasificación, no una operación del usuario).

---

## B) Comparativo Producido vs Programado (solapamiento)

> Recordatorio: se elige en Ajustes con `comparison_date_mode`
> (`models/mrp_reschedule_config.py:130-141`). Opciones: por fecha de cierre, por fecha de
> inicio, **solapamiento completo** y **proporcional por duración**.

### B1 🟠 "Solapamiento completo" cuenta cada orden entera en cada mes que toca (doble conteo)
- **Dónde:** `models/mrp_planner_dashboard_mo.py` (líneas ~511-525).
- **Hoy:** una orden de fabricación (OF) que cruza varios meses suma su cantidad **total**
  en cada mes. Si mirás abril, mayo y junio por separado, la misma OF aparece entera en
  los tres.
- **Consecuencia:** si el usuario suma meses, los totales se inflan. Está avisado en el
  texto de ayuda de Ajustes, o sea es "a propósito", pero puede confundir.
- **Opciones:**
  1. Dejarlo (es esperable en una vista mes-a-mes tipo forecast).
  2. Acotar la cantidad al período (ya existe ese comportamiento en el modo "proporcional").
- **Recomendación:** dejarlo, pero reforzar el aviso en la UI del comparativo (no solo en
  Ajustes), para que quede claro que no hay que sumar meses.

### B2 🟠 "Proporcional" mezcla programado prorrateado con producido real → el % puede dar raro
- **Dónde:** `models/mrp_planner_dashboard_mo.py` (líneas ~472-510).
- **Hoy:** lo **programado** se reparte por la fracción de tiempo que la OF pasa en el mes;
  lo **producido** se toma de los movimientos de stock reales fechados en el mes (dato
  exacto, sin prorratear).
- **Consecuencia:** si una OF larga registra toda su producción en un solo mes, ese mes
  puede mostrar >100% (incluso >300%) de cumplimiento, y ~0% en los otros meses. El % es
  matemáticamente correcto pero engañoso.
- **Opciones:**
  1. Dejarlo (el producido real es el dato más fiel; el % es orientativo).
  2. Prorratear también el producido por tiempo (coherente entre sí, pero deja de ser un
     dato "real" y pasa a ser una estimación).
  3. No mostrar % por mes en este modo, solo cantidades absolutas.
- **Recomendación:** Opción 1 o 3. Prorratear el producido (Opción 2) lo haría más
  "prolijo" pero menos honesto. Decidir según qué te importa más: fidelidad del dato
  producido vs. que el % cierre lindo.

### B3 🟠 El "producido" se mide distinto según el modo
- **Dónde:** `models/mrp_planner_dashboard_mo.py` (línea ~525 vs ~497-500).
- **Hoy:** en "completo" (y en "por fecha de inicio/cierre") el producido es el acumulado
  total de la OF (`qty_produced`); en "proporcional" es lo movido a stock dentro del mes.
- **Consecuencia:** cambiar el modo cambia el número de "producido" del mismo período de
  una forma que el usuario no espera.
- **Opciones:**
  1. Unificar la definición de "producido" entre modos.
  2. Dejarlo y documentar la diferencia claramente.
- **Recomendación:** decidir junto con B2. Si se elige medir el producido siempre por
  movimientos reales del período, B2 y B3 se resuelven juntos y quedan consistentes.

### B4 🟡 KPI "OFs terminadas" mide un universo distinto al del comparativo
- **Dónde:** `models/mrp_planner_dashboard_mo.py` (líneas ~564-568).
- **Hoy:** el contador de "OFs terminadas" cuenta por `date_finished` en el rango, sin
  importar el modo elegido. Puede haber OFs que entran al programado (por solape) pero no
  a este contador, y viceversa. El código lo declara intencional.
- **Consecuencia:** el usuario podría esperar que "terminadas" sea un subconjunto del
  comparativo y no siempre lo es.
- **Opciones:** dejarlo (documentado) o alinear ambos criterios.
- **Recomendación:** dejarlo; a lo sumo aclararlo en el tooltip del KPI.

### B5 🟡 Caso "programado = 0 y producido > 0"
- **Dónde:** `models/mrp_planner_dashboard_mo.py` (líneas ~528-538).
- **Hoy:** si no había nada programado pero se produjo algo, el % de cumplimiento muestra
  0% (no hay división válida) y el desvío queda negativo.
- **Consecuencia:** "0% de cumplimiento" cuando en realidad hubo sobreproducción es
  confuso.
- **Opciones:** mostrar un estado especial ("sin plan / sobreproducción") en vez de 0%.
- **Recomendación:** mejora de UI menor; hacerla si molesta en la práctica.

### B6 🟡 Diferencia de fallback entre Comparativo (MO) y Forecast
- **Dónde:** `models/mrp_planner_dashboard_mo.py` (~486-487) vs
  `models/mrp_planner_dashboard_forecast.py` (~291-297).
- **Hoy:** cuando una OF no tiene fecha de inicio, el comparativo le asigna la cantidad
  completa al período y el forecast la ubica en el mes de cierre. Comportamientos distintos
  en ese caso borde.
- **Consecuencia:** divergencia mínima solo con datos incompletos.
- **Recomendación:** unificar el fallback; muy bajo impacto.

---

## Estado de las decisiones

**Todas las decisiones fueron tomadas e implementadas** (A1–A7, B1, B2, B4, B5, B6).
Los ítems B3 quedaron "como están" por decisión del usuario (documentados).

- **A3** — La referencia de variación de precio es ahora **configurable con 3 opciones**
  (`supplier_price_var_method`): costo estándar, lista de proveedor o **precio anterior
  pagado** (default). Ese único ajuste controla **tanto la clasificación ABC como la columna
  del panel de análisis**, así siempre coinciden. Con "precio anterior" cada compra se compara
  con la compra previa del mismo producto al mismo proveedor (tendencia de precio, independiente
  del costo estándar volátil). *(`mrp_partner_category.py`, `mrp_planner_dashboard_supplier.py`,
  `mrp_reschedule_config.py`, `supplier_analysis_widget.js`, config/vista/docs actualizados.)*
  Nota: en instalaciones existentes el ajuste conserva su valor guardado; para obtener el
  comportamiento por defecto (precio anterior) hay que setearlo en Ajustes → "Referencia para
  variación de precio".
- **B6** — El fallback del comparativo cuando una OF no tiene fecha de inicio válida ahora usa
  la **fecha de cierre** (cantidad completa solo si el cierre cae en el período), igual que el
  forecast. *(`mrp_planner_dashboard_mo.py`.)*

Decisiones posteriores (revisión del documento Word de fórmulas):
- **S1** — La clasificación ABC por entrega a tiempo y la combinada excluyen del denominador
  las recepciones sin fecha (criterio unificado con el panel de análisis de proveedores).
  *(`mrp_partner_category.py`.)*
- **S2** — Los totales por producto de precisión de forecast (Simple, WAPE, Sesgo) respetan
  la fuente del «real» configurada (demanda u entregas), igual que celdas y KPI global.
  *(`mrp_forecast_calc_mixin.py`.)*
- **4.8 (opción B)** — La columna "ABC período" del análisis de clientes ahora se calcula
  **al vuelo** por participación en la facturación del rango visible (A ≤ a%, B ≤ a%+b%,
  C = resto; acumulado exclusivo). Los umbrales de Ajustes ahora sí se usan; tooltip
  explicativo. *(`mrp_planner_dashboard_customer.py`, widget/row XML, JS.)*
- **4.1 (opción 2, simetría física/cumplimiento)** — Toda tasa de entrega por cliente muestra
  ahora **ambas tasas**: "% Cumplim." (entregado de los pedidos del período ÷ pedido) y
  "% Físico" (despachado dentro del período, de cualquier pedido ÷ pedido; puede superar
  100%). Aplica en: tabla principal, KPIs superiores (Cumplim. prom. + Física prom.),
  detalle del cliente (cards, gráfico mensual con dataset "Despachado" y desglose por mes
  de confirmación del pedido en el tooltip, tabla por producto), export y ordenamiento.
  Ambas comparten el semáforo configurable de entrega. *(`mrp_planner_dashboard_customer.py`,
  `customer_analysis_widget.js/.xml`, `customer_analysis_row.xml`,
  `customer_analysis_detail_panel.xml`, `customer_analysis_charts.js`; docs
  `formulas.md` §4.1/§4.1b y `docs.md`.)*

Detalle de lo implementado en esta ronda:
- **A1** — Etiqueta "Pareto invertido" → "Ranking por percentil" (variación de precio y
  devoluciones), en config, vista de ajustes y docs.
- **A2** — % entrega a tiempo: las recepciones sin fecha se excluyen del denominador y se
  informan en el tooltip (por proveedor y global). *(`mrp_planner_dashboard_supplier.py`,
  `supplier_analysis_widget.js`.)*
- **A4** — Período de análisis con meses calendario exactos (`relativedelta`) en lugar de
  N×30 días. *(`mrp_partner_category.py`.)*
- **A5** — Se agregó límite superior de fecha (`<= fin`) a todos los métodos ABC de
  proveedores y clientes, para no incluir OCs/SOs con fecha futura.
- **A6** — Cortes RFM (recencia, frecuencia y score A/B/C/D) expuestos como campos de
  configuración en Ajustes → "Parámetros RFM" (compartidos por clientes y proveedores).
  *(`const.py`, `mrp_reschedule_config.py`, `res_config_settings_views.xml`,
  `mrp_partner_category.py`.)*
- **A7** — Unificación de `sudo()` en todos los modelos leídos por los cálculos ABC
  (purchase.order, sale.order, stock.picking, stock.move, purchase.order.line).
- **B1** — Badge visible en el comparativo con el criterio de fechas activo (aviso de doble
  conteo en "solapamiento completo" y de producido real vs. programado prorrateado en
  "proporcional"). *(`mo_dashboard_widget.js` / `.xml`.)*
- **B2** — Notas del criterio activo anexadas a los tooltips del comparativo.
- **B4** — Tooltip del KPI "OFs completadas" aclara que se cuenta por fecha de fin,
  independiente del criterio, y puede no coincidir con el comparativo de cantidades.
- **B5** — Caso programado=0 y producido>0: se muestra "s/plan" (sin plan / sobreproducción)
  en vez de 0%, tanto por producto como en el KPI global. *(`mrp_planner_dashboard_mo.py`,
  `mo_dashboard_widget.js` / `.xml`.)*

Documentación (`docs/formulas.md`, `docs/docs.md`) actualizada para todos los ítems
anteriores.

---

## Registro de correcciones ya aplicadas (no requieren decisión)

- ✅ 🔴 **ABC por devoluciones — ranking invertido.** Los proveedores con **cero
  devoluciones** (los mejores) quedaban en E (el peor) porque "sin devoluciones" se
  confundía con "sin datos". Se agregó una base de proveedores con OCs en el período que
  parten de 0 devoluciones, para que se clasifiquen como A.
  *(`models/mrp_partner_category.py`, método `abc_quality_returns`.)*

- ✅ 🟠 **Corte Pareto — el ítem dominante no caía en A.** El acumulado se sumaba antes de
  comparar, así que el cliente/proveedor más grande podía saltarse la categoría A (o, en
  casos muy concentrados, dejar a todos fuera de A). Se cambió a **acumulado exclusivo**
  (comparar antes de sumar): ahora el registro más grande siempre cae en A.
  *(`models/mrp_abc_helpers.py` → `_assign_abc_pareto`, y el modo participación/PxQ en
  `models/mrp_partner_category.py`.)*

- ✅ **Documentación de rotación (forecast, método "por unidades").** Se corrigió la doc
  que decía "stock actual" cuando el código usa "stock promedio del período".
  *(`docs/formulas.md` §3.9 y `docs/docs.md` tabla "Por unidades".)*

---

## Falsos positivos verificados (no hay nada que hacer)

- ✔️ **Conteo de órdenes (`partner_id_count`).** Se sospechó un posible error de clave que
  rompería el ABC por volumen/frecuencia. Al revisar el código, la clave es válida en
  Odoo 18 (se pide `id:count` y el groupby genera `partner_id_count`). **Funciona bien.**

- ✔️ **Divisiones por cero y husos horarios en el comparativo.** Todas las divisiones
  tienen guarda; las fechas se comparan en UTC de forma coherente entre backend y frontend.
  **Sin problemas.**

---

## Revisión pre-producción (2026-07-25)

Se ejecutó una auditoría de 6 dimensiones (seguridad, multiempresa, performance,
dependencias, código muerto y configuración) previa al pase a producción. Fixes aplicados:

- **Seguridad multiempresa:** filtros `company_id` + guards de grupo en el servidor
  (`_ensure_planner_group`) en los RPCs de ventas, clientes, forecast y quiebres; colapso
  del caso `allowed == []` (usuario sin depósitos permitidos no ve datos ajenos).
- **Dependencias:** `mrp_subcontracting` agregado a `depends` y `mrp_workorder` eliminado.
- **Migraciones:** carpeta `migrations/` (18.0.46.0.0) eliminada — el módulo se instala fresco.
- **Performance:** batcheo de la estrategia 4 de entregas de OC, cota de 365 días en el
  cálculo de días-en-quiebre, cota de 6 meses en el historial de "precio anterior pagado"
  e invalidación correcta del `ormcache` de depósitos.
- **Seguridad de registros:** record rules para los modelos hijos de
  `mrp.production.request`; guard de `group_scheduling` en calcular/confirmar.
- **Limpieza:** eliminación de adjuntos temporales de export, ajustes muertos
  (meses por defecto del forecast, período preseleccionado de clientes) y código muerto
  (`mo_list_widget`, `MrpTooltip`, 16 acciones sin uso del mixin, imports).

## Auditoría post-split de módulos (2026-08-06)

Auditoría de 5 dimensiones (separación de módulos, seguridad, código muerto, tamaño de
archivos y backlog) sobre los tres módulos — base 18.0.7.0.0, scheduling 18.0.5.2.1 y
dispatch 18.0.3.0.0 — tras mover el Panel de Inventario al módulo base (migración
18.0.6.0.0) y fusionar el panel de Movimientos dentro del de Inventario.

- **Separación de módulos: limpia.** Sin modelos ni helpers duplicados (todo por
  `_inherit`); `depends` completos en los tres manifests; cada módulo declara ACLs solo
  de sus modelos; referencias cruzadas siempre calificadas (`odoo_mrp_planner.*`); la
  pre-migración 18.0.6.0.0 reasigna bien los `ir_model_data` movidos; todos los anchors
  que hereda el dispatch (drills, `inventory_settings_row`, form de Ajustes) existen en
  el base. El circuito de despacho está completo: tipos elegibles con precarga y
  sincronización (limpia estados al excluir un tipo), hooks del panel
  (`_inventory_dispatch_enabled/_queue_ids/_can_dispatch`) y columna Despacho agregada
  por herencia a los drills.
- **Seguridad: sin hallazgos accionables.** Los tres RPC del Panel de Inventario llaman
  `_inventory_ensure_group()` antes de leer con `sudo()`; todos los `sudo()` nuevos
  están comentados; el filtrado por depósito sigue entrando únicamente por
  `_get_allowed_wh_ids()` (vía `_inventory_effective_whs`). Dos anotaciones **por
  diseño** (no bugs): (a) ningún `action_open_*` de los cinco paneles lleva guard — solo
  crean el transient; los datos se protegen en los `get_*`; (b) los campos `x_qty_*` de
  `stock.picking` no filtran por depósito: muestran cantidades del propio remito (ya
  protegido por record rules) y la disponibilidad por cadena cruza depósitos a propósito.
- ✔️ **Falso positivo verificado:** el `(3, ref('group_inventory_admin'))` de
  `odoo_mrp_planner_dispatch/security/groups.xml` no es un bug: deshace a propósito la
  herencia que existía hasta v18.0.2.x (los grupos de Inventario se asignan por usuario,
  no vía Administrador del planificador) y en instalaciones frescas es un no-op.
- ✅ **Código muerto eliminado:** campo `x_qty_pieces` + `_compute_x_qty_pieces`
  (reemplazados en los drills por los almacenados `x_qty_done` / `x_qty_pending_store`)
  y el helper `_inventory_wh_domain`, nunca llamado. Verificados **vivos** antes de
  borrar (búsqueda por string en todo el repo): `_planner_qty_move_date_dom` (lo usa
  `_compute_x_qty_chain` con el contexto `planner_date_from/_to` que manda el widget),
  `STATE_LABELS`/`rowStateLabel` y `_dispatch_chain_types`.
- 🟡 **Tamaño/responsabilidad (diagnóstico, sin refactor aplicado):** hay ~450 líneas de
  lógica casi idéntica repetida entre `customer_analysis_widget.js`,
  `stock_break_widget.js` e `inventory_dashboard_widget.js` (orden/filtro/paginación,
  pestañas de agrupación, selección de filas, dropdowns multi-select de depósito/tipo,
  export). `customer_analysis_widget.js` (~1440 líneas) siguió creciendo porque cada
  iteración de UX (panel lateral de detalle, selección, persistencia, export) se agregó
  al archivo principal — solo los gráficos se extrajeron a
  `customer_analysis_charts.js`. `mrp_reschedule_config.py` (~990) concentra 8 dominios
  de configuración (alertas, forecast, categorías ×3, análisis de clientes,
  inventario/snapshots). Propuesta en el backlog (requiere decisión).

## Ejecución de las decisiones de la auditoría (2026-08-06, tarde)

Las tres decisiones que la auditoría dejó pendientes fueron confirmadas y ejecutadas
(commits separados por riesgo). Con esto se cierran los tres ítems que la auditoría
había agregado al backlog, más el C5 histórico.

- ✅ **(a) Refactor de mecánica compartida JS + split de la config.**
  - Nuevos módulos `static/src/js/planner_table.js` (orden genérico, pestañas de
    agrupación, paginación), `planner_selection.js` (selección de filas),
    `planner_multiselect.js` (dropdowns multi-selección) y `planner_export.js`
    (CSV/Excel); `kpiNumClass` pasó a `forecast_formatters.js`. Los widgets de
    Inventario, Quiebres y Clientes delegan en las factories y conservan wrappers de
    una línea para sus templates (sin cambios de template ni de comportamiento).
  - Panel lateral y filas expandibles de clientes extraídos a
    `customer_analysis_panel.js` (mismo patrón que `customer_analysis_charts.js`).
  - `mrp_reschedule_config.py` (994 líneas) dividido por dominio en
    `mrp_reschedule_config_forecast.py`, `_categories.py` y `_inventory.py`
    (verificado por script: 109 campos, cero perdidos/duplicados). De paso se
    eliminaron el import muerto de `mrp_abc_helpers` y `_logger` sin uso.
  - Tamaños finales: clientes 1436→1270, quiebres 954→899, inventario 945→855,
    config 994→527.
- ✅ 🔴 **Bug: restauración de filtros rota en clientes Y forecast (TypeError).**
  `restoreFilters` se llamaba ANTES de crear `this.state` (useState): con filtros
  guardados de una visita anterior el widget tiraba TypeError al remontarse (el Panel
  de Ventas crasheó en staging por el ForecastWidget); sin guardados, la restauración
  era un no-op. Venía de la ola de homogeneización del 2026-08-06 a la mañana
  (persistencia CA/FC). Corregido moviendo la llamada después de crear el estado; los
  demás widgets con persistencia (inventario, quiebres, OFs, OCs) ya tenían el orden
  correcto — verificado por script sobre los 6.
  *(`customer_analysis_widget.js`, `forecast_widget.js`.)*
- ✅ **(b) C5 cerrado — días de atraso en los KPI de alertas (decisión: máximo).**
  Las cards "OFs atrasadas" (Producción) y "Vencidas" (Compras) muestran el dato de
  días junto al conteo ("máx. 12 días"), con estadístico configurable en Ajustes →
  Alertas (`alert_delay_stat`: Máximo default / Promedio). Producción lo calcula desde
  la fecha de fin planificada de la OF de cada alerta activa; Compras sobre el mismo
  conjunto exacto del KPI (`kpi_overdue_rs`, por `date_planned`). Con conteo 0 no se
  muestra. Campo nuevo en la config ⇒ **requiere `-u`** (base v18.0.7.1.0).
- ✅ **(c) ARQUITECTURA.md actualizado y doc de sesión archivado.** El doc ahora cubre
  la suite de 3 módulos (tabla de módulos y depends), el split de la config, el Panel
  de Inventario (`mrp_planner_dashboard_inventory.py`, `mrp.dispatch.stock.log` /
  `mrp.planner.kpi.monthly`, campos `x_qty_*` de stock.picking), los grupos de
  Inventario/despacho (incluida la no-herencia intencional de `group_admin` →
  `group_inventory_admin`), los helpers `planner_*` y una sección completa de
  `odoo_mrp_planner_dispatch`. `docs/sesion-2026-08-03-panel-inventario.md` →
  `docs/archivo/` (describía el estado previo al split).

Pendiente de verificación (no había Odoo local): smoke test en staging de los 3
paneles refactorizados (filtros/orden/pestañas/selección/export/despacho masivo),
la card de días de atraso en Producción y Compras, y el `-u odoo_mrp_planner`.

## Consistencia KPI ↔ sublistas del Panel de Inventario (2026-08-07)

Reporte: al abrir "Ver →" en las cards, la columna "Demanda (Pz)" no cuadraba con
el KPI ni con Con stock + Sin stock de la misma lista.

- 🔴 **Causa:** la columna "Demanda (Pz)" usaba `x_qty_pending_store`, un campo
  ALMACENADO que sumaba TODAS las líneas pendientes del remito **sin el recorte por
  rango de fechas**, mientras el KPI y las columnas Con/Sin stock usan la demanda
  **del rango** (por línea, vía contexto `planner_date_from/_to`). Resultado: KPI =
  Con stock + Sin stock, pero ≠ "Demanda (Pz)"; y dentro de la lista las tres no
  cerraban. Además, las recepciones mostraban Con stock calculado en el drill mientras
  el panel las fuerza a 0.
- ✅ **Fix (v18.0.7.2.0, requiere `-u`):** se reemplazó `x_qty_pending_store` por
  `x_qty_pending_chain`, calculado por el mismo `_compute_x_qty_chain` y con el mismo
  universo del rango, de modo que **Demanda = Con stock + Sin stock** y el total al pie
  cierra con el KPI. Se agregó la regla de recepciones (Con stock = 0) al compute. El
  campo almacenado quedó eliminado.
- **#1:** se probó mostrar las 3 columnas también en "Validados del período", pero
  para remitos entregados Con/Sin stock no aplican (Demanda = Con stock, Sin stock = 0)
  y confundía; decisión de Franco: el drill de Validados vuelve a una sola columna
  "Cantidad hecha". Las sublistas de pendientes conservan las 3.
- **Redondeo KPI ↔ total de la lista:** con "Forzar cantidades enteras" el KPI redondea
  por fila y la lista suma en crudo (decimales), de ahí un residual de pocas piezas
  sobre millones (< 0,0001%). Decisión de Franco: se deja así (cosmético).
- **Límite conocido (respuesta a "¿suma por grupo?"):** al ser recortadas por fecha,
  las tres columnas no pueden almacenarse ⇒ **totalizan al pie** (suma de las filas
  cargadas, que es lo que cuadra con el KPI) pero **no por grupo** si se agrupa la
  lista manualmente. Es intrínseco a un valor dependiente del rango en una lista nativa.
  Residual posible de ±1 por el redondeo "Forzar cantidades enteras".
- **#3 — diferencia vs. "Análisis de movimientos" nativo: es intencional, no un bug.**
  El panel acota además por universo de tipos de la compañía, por el/los depósito(s)
  seleccionados o permitidos, por estado del remito (confirmado/en espera/preparado) y
  por el corte de antigüedad de Ajustes; el filtro nativo sobre `stock.move` no tiene
  esas restricciones, por eso da mayor. Sin cambio de código.

## Criterio Con/Sin stock configurable por estado del movimiento (2026-08-10)

Franco observó que el criterio "por cadena" marcaba casi todo como "con stock"
(un subcontratista "en espera de otra operación" figuraba con stock porque un
eslabón anterior tenía reserva), y que operaciones internas presentes en el
Análisis de movimientos nativo no aparecían en la lista del panel.

- ✅ **Decisión (v18.0.7.3.0, requiere `-u`):** el panel deja de usar la
  disponibilidad por cadena y clasifica Con/Sin stock por **estado del
  stock.move**, configurable en Ajustes → Inventario. "Con stock" suma solo la
  **cantidad reservada** del movimiento (parcialmente disponible: solo esa
  parte), así Demanda = Con stock + Sin stock cierra.
  - 4 estados editables (Con/Sin stock), defaults acordados con Franco:
    Disponible = con, Parcialmente disponible = con, En espera de
    disponibilidad = sin, En espera de otro movimiento = sin.
  - Draft/Cancel no cuentan; Done va a Validados (fijos, descritos en Ajustes).
- ✅ **Cierra el #2:** al filtrar filas por estado del movimiento (como el
  nativo) en vez de por estado del remito, las operaciones internas que
  faltaban entran a la lista. Se eliminó el override de recepciones (una
  recepción "Lista" reservó su cantidad → con stock, por el mismo criterio).
- **No se tocó** la Tasa de entrega s/ disponible (snapshots/consolidado):
  conserva su definición por cadena, es una métrica histórica aparte.
- Pendiente de verificación en staging (no había Odoo local): que los números
  del panel cierren con el nativo filtrando por los mismos estados, y el
  comportamiento de las recepciones "Listas".

## Auditoría v18.0.7.4.0 (2026-08-10)

Auditoría de los tres módulos partiendo del estado post-refactor y post-cambios
de inventario. Resultado: **sin defectos accionables**; el detalle:

- **Refactor anterior — verificado por código (no había Odoo local):**
  - Split de `mrp.reschedule.config` en 4 archivos: **114 campos, cero
    duplicados, cero pérdidas** (los 109 documentados + 4 `inventory_state_*`
    del 2026-08-10 + 1 `alert_delay_stat` de C5; todo explicado).
  - `restoreFilters` se llama **después** de `useState` en los 6 widgets con
    persistencia (no se reintrodujo el orden roto).
  - Los 4 mixins (`planner_table/selection/multiselect/export`) exportan e
    importan sin referencias rotas; `planner_multiselect` solo en inventario y
    quiebres (clientes no tiene dropdowns multi-select — correcto).
- **`mrp_dispatch_stock_log.py` (604 líneas) — cohesivo, sin dividir.** Es un
  único subsistema: pipeline de la Tasa de entrega s/ disponible (snapshot
  diario → consolidado mensual → retención → cálculo de tasa), con dos modelos
  acoplados (`mrp.dispatch.stock.log` + `mrp.planner.kpi.monthly`). Sin código
  muerto. Seguridad: el cron `_cron_dispatch_snapshot` es de sistema, itera
  empresas con sudo y acota **cada** búsqueda/creación por `company_id`; los
  `sudo()` son propios de un modelo de fondo y están explicados en docstrings.
  Nota menor de estilo: un par de `sudo()` no tienen comentario inline (sí en
  docstring) — no es un hallazgo de seguridad.
- **Criterio Con/Sin stock por estado del movimiento — verificado completo.**
  Los 4 estados configurables (Disponible / Parcialmente disponible / En espera
  de disponibilidad / En espera de otro movimiento) cubren **todos** los estados
  pendientes reales de `stock.move`; draft/cancel quedan excluidos y done va a
  Validados, así que **ningún estado queda sin clasificar**. `Demanda = Con
  stock + Sin stock` cierra para **cualquier** configuración (sin = demanda −
  con, con = mín(reservado, demanda) ≤ demanda). No quedó ningún resabio del
  criterio viejo "por cadena" en el panel: la única llamada a
  `_chain_available_qty()` es la de la tasa/snapshots (línea 331), que conserva
  ese criterio a propósito.
- **`mrp_planner_dashboard_customer.py` (~961 líneas) — se deja como está.** Es
  una responsabilidad grande pero cohesiva: dos RPC (`get_customer_analysis_data`
  ~525 líneas y `get_customer_detail` ~358) del análisis de clientes. Dividir en
  archivos agregaría acoplamiento sin beneficio funcional. Se anota como backlog
  (opcional, sin urgencia) un refactor **interno** —extraer métodos privados
  (`_load_period_data`, `_unify_by_vat`, cálculo de lead time), reusar
  `mrp_abc_helpers._assign_abc_pareto` en vez del ABC inline, y unificar
  `_to_date`/`_parse_date`—; no se toca ahora porque es código que anda y sin
  motivo funcional el riesgo no se justifica (el ABC inline podría diferir a
  propósito del ABC de categorías).
- **Seguridad y código muerto (barrido general):** sin código muerto en los tres
  módulos (verificado por string); guards de grupo en los 3 RPC del panel de
  inventario; filtrado por depósito sigue entrando por `_inventory_effective_whs`
  / universo de tipos; los 4 campos `inventory_state_*` heredan
  `groups=group_inventory_admin` de la pestaña Inventario. Falso positivo
  verificado: `_dispatch_chain_keys()` no valida `company_id` de sus ids, pero es
  interno y sus únicos callers (pipeline de snapshot/tasa) ya vienen acotados por
  compañía — no es explotable.

## Cumplimiento Producido vs Programado — ponderado y configurable (2026-08-10)

Franco planteó que el KPI global del comparativo era poco representativo para un
mix de producción. Diagnóstico: el número era `Σ producido / Σ programado` sobre
cantidades crudas → (1) mezclaba unidades de medida, (2) la sobreproducción de un
producto compensaba el faltante de otro, (3) lo dominaba el producto de mayor
volumen. Decisión (charlada y acordada): hacerlo **configurable**.

- ✅ **Implementado (v18.0.7.7.0, requiere `-u`):**
  - Ajustes → Producción, **"Ponderación del cumplimiento"**: Cantidad / Valor–
    precio de venta / Valor–costo / Horas de CT (peso por unidad; horas = tiempo
    de la ruta de la BoM). Default **Valor–costo**. Cada opción aclara en el help
    su requisito de dato.
  - **"Cumplimiento con tope al 100% por producto"** (fill rate), default **activo**:
    la sobreproducción de un producto no compensa el faltante de otro.
  - Fórmula global: `Σ(mín(prod,prog)·w) / Σ(prog·w) × 100` (con tope) — ver
    `docs/formulas.md` §1.4b.
  - **Tarjeta nueva "Productos en target"** (§1.4c): conteo mix-justo (cada
    producto pesa igual) de cuántos llegaron al umbral verde.
  - Las tarjetas Programado / Producido / Desvío se muestran en la magnitud
    ponderada ($ u horas); los productos sin el dato (precio/costo/ruta) se
    excluyen con aviso visible en el panel.
- **Alcance:** la tabla por producto no se tocó (sigue por cantidad; su % por
  fila es §1.4). El default cambia el número respecto de la versión anterior
  (era Cantidad sin tope) — decisión aceptada por Franco.
- Pendiente de verificación en staging (sin Odoo local): en especial la
  ponderación por Horas de CT, que es una aproximación (Σ tiempo de operaciones
  ÷ cantidad de la BoM); confirmar que las BoM de Giacomelli tengan operaciones.

## Filtro numérico por columna en Quiebres de stock (2026-08-10)

A pedido de Franco, la tabla de quiebres gana un filtro numérico estilo Odoo
sobre las columnas numéricas (Stock actual, Mínimo, Pronóstico, Plazo fab.,
Rotación).

- ✅ **Implementado (v18.0.7.8.0):** botón "Filtro numérico" con popover que arma
  condiciones `columna [>, ≥, <, ≤, =, ≠] (valor | otra columna)`. "Contra qué"
  puede ser un número fijo **o** otra columna numérica (ej. "Stock < Mínimo",
  "Pronóstico < Mínimo"). Cada condición queda como chip removible; se combinan
  con **Y**. Todo client-side (el dataset ya está cargado), instantáneo.
- Compone con el resto: búsqueda + tipo + ubicación + numérico aplican juntos, y
  la agrupación (pestañas) y los KPIs/totales se calculan sobre ese conjunto ya
  filtrado (`_applyCommonFilters` es la base común de la tabla y de
  `baseFilteredForGroups`). Persistido en `numFilters` (sobrevive al remontaje).
- La igualdad/desigualdad usa tolerancia (1e-6) para floats; las filas sin dato
  en la columna comparada no matchean.

### Generalización a la barra de búsqueda compartida (2026-08-10, cont.)

A pedido de Franco, el filtro numérico se movió de un botón aparte a la **barra
de búsqueda compartida** (`PlannerSearchBar`), con el look de Odoo: las
condiciones son facetas en la barra y el armador vive en su dropdown. Así queda
reutilizable. Helper compartido `applyNumericFilters` en `planner_table.js`.

- ✅ Disponible en: **Quiebres** (migrado a la barra), **Inventario** y
  **Análisis de clientes**. En todas compone con búsqueda/tipo/agrupación y los
  KPIs/pestañas se calculan sobre el conjunto filtrado.
- ✅ **Modal "Agregar filtro personalizado" estilo Odoo (2026-08-10, cont.):** el
  armador dejó de ser inline y es un modal con varias reglas `columna · operador
  · valor/columna`, "Nueva regla", tachito por regla, y toggle **Coincidir
  todas / cualquiera** (Y/O). Cada modal produce UN grupo `{match, rules}` que
  entra como una faceta en la barra (removible). `applyNumericFilters` evalúa
  grupos (dentro: Y/O según match; entre grupos: Y) y es retrocompatible con las
  condiciones sueltas persistidas. No se hizo el desplegable en 3 columnas
  (cosmético, descartado por Franco).
- ✅ **Forecast y Proveedores (2026-08-10, cont.):** verificado que ambos cargan
  el dataset completo client-side (Forecast pagina en el cliente; Proveedores
  filtra el texto en el servidor pero devuelve todas las filas y pagina en el
  cliente), así que el filtro numérico client-side es correcto. Forecast:
  columnas Forecast/OFs/Entregado/Demanda/Stock/Rotación/Cobertura/P. venta,
  hook en `forecast_filters.baseFilteredRows`. Proveedores: Monto/% A tiempo/
  Retraso/% Completas/Lead time/Var. precio, hook en un getter base usado por
  la tabla y las pestañas (no persiste, como el resto del panel).
- ❌ Fuera: OCs y OFs. Paginan en servidor por volumen (datos transaccionales,
  potencialmente miles de filas por período) y no usan la barra. Se evaluó
  pasarlos a client-side (rewrite de carga + KPIs + drills) o sumar filtro
  numérico server-side (dominio "columna vs valor", sin "columna vs columna" ni
  OR): **decisión de Franco (2026-08-10) — dejarlos como están**. Ya tienen los
  drills nativos de Odoo con "Agregar filtro personalizado" para filtrar por
  número si hace falta.

## Panel de Análisis de producción — OEE/OOE/TEEP y nivel de captura (2026-08-11)

**Contexto.** El panel de Análisis de producción mide la parte productiva por pestañas.
La dimensión **Calidad** (tasa de scrap = desecho ÷ (producido + desecho)) es exacta y no
depende de ningún registro extra, así que se implementó directo en la pestaña Scrap.

**Decisión sobre OEE / OOE / TEEP.** Las tres son Disponibilidad × Rendimiento × Calidad
sobre tres bases de tiempo (tiempo registrado / turno de calendario / calendario 24×7).
Su descomposición A×P×Q **requiere que se registren tiempos y paros con motivo** en la app
Taller/Órdenes de trabajo (`mrp.workcenter.productivity` con `loss_type`
availability/performance/quality/productive). Sin ese registro, Disponibilidad y Rendimiento
no se pueden separar de forma confiable (el tiempo de una avería queda escondido dentro de
`duration`), por lo que un OEE armado sin él sería un compuesto inventado en dos tercios.

**Implementación (módulo estándar, no cableado a un cliente):** se agregó el toggle de
config `enable_oee` (Ajustes → Producción, apagado por defecto). Apagado = nivel Calidad
(sin OEE). Encendido = aparece la pestaña **OEE** por centro de trabajo, que **lee el dato
nativo** de Odoo y arma OEE/OOE/TEEP + la descomposición. Si no hay registros de
productividad en el período, avisa "sin registros" en vez de mostrar ceros. Así el módulo
sirve tanto para quien registra paros (enciende y ve OEE real) como para quien no (lo deja
apagado). Giacomelli hoy **no** registra paros → queda en nivel Calidad.

**Mapeo de denominadores (para retomar/validar):** PPT = tiempo registrado; Run = PPT −
pérdidas de disponibilidad; Net = Run − pérdidas de rendimiento; Fully = tiempo productivo.
OEE = productivo ÷ PPT · OOE = productivo ÷ horas de turno (resource.calendar) · TEEP =
productivo ÷ (24 h × días). **A validar en staging:** unidad de `mrp.workcenter.productivity.duration`
(se asumió minutos) y los valores de `loss_id.loss_type`.

**Reencuadre de "Eficiencia":** la pestaña plan-vs-real se renombró **"Plan vs Real"** con
nota de que es precisión de planificación, **no** el Performance del OEE.

## Nuevos KPIs de Ventas: precio prom. entregado, dona por familia, demanda insatisfecha y ref de proveedor (2026-09-15)

**Contexto.** Rama `18.0-dev-kpis`: tanda de mejoras sobre los paneles de Ventas y Compras,
más un panel nuevo de demanda insatisfecha. Todo lectura (TransientModels del dashboard),
sin tocar el motor de programación.

- ✅ **Precio promedio entregado (Análisis de clientes, v18.0.12.17.0):** junto al "precio
  promedio pedido" existente. `avg_price_delivered = monto entregado ÷ qty entregada`, con el
  monto entregado calculado por línea (`precio unitario × qty_delivered`). Difiere del pedido
  cuando el mix entregado ≠ mix pedido. Aparece en cards KPI, columna de tabla e inline de
  detalle; respeta PxQ/Real. *(mrp_planner_dashboard_customer.py + customer_analysis_widget.*)*

- ✅ **Distribución de ventas por familia (Panel de ventas, v18.0.12.18.0):** segunda dona
  que reparte por `categ_id` (nombre hoja) junto a la dona por categoría ABC, sobre el top-N
  visible. *(mrp_planner_dashboard_sales.py + sales_chart_widget.*)*

- ✅ **Análisis de demanda insatisfecha (panel nuevo, submenú Ventas):** backlog pendiente =
  `max(0, pedido − entregado)` valuado a precio unitario, agregado por cliente/producto/familia.
  Decisiones de criterio:
  - **Alcance = acotado al período** (de los pedidos confirmados en el rango), no snapshot de
    backlog abierto — coherente con el análisis de clientes.
  - **Antigüedad del pendiente CONFIGURABLE** (`unmet_backlog_age_method`): ponderada por
    cantidad `Σ(pend×días)÷Σpend` (default) o pedido más antiguo. El tooltip muestra ambas.
  - **Cruce con quiebres (solo producto):** columna "días en quiebre" reusa `break_days` del
    panel de quiebres (días bajo el mínimo, vía nuevo `_stock_break_days_map`, acotado al set
    con faltante) + chip **Diagnóstico** = Crónico / Sin stock / Fulfillment / OK, con umbral
    `BACKLOG_OLD_DAYS = 15`. No es "rotación": es quiebre × antigüedad.
  - **Unificación por casa matriz** en modo cliente reusando el flag `customer_unify_by_vat`.
  - **Filtros dedicados por sección:** una línea para el gráfico y otra para cards+tabla,
    con **datasets independientes** (dos RPCs); selector de columnas con drag & drop
    (`useColManager`). *(mrp_planner_dashboard_unmet.py: get_unmet_demand_data /
    action_open_unmet_demand / action_open_unmet_lines; unmet_demand_widget.*)*

- ✅ **Columna "Referencia" (ref) en Análisis de proveedores (v18.0.12.23.0):** campo
  `res.partner.ref`, opcional (oculta por defecto), activable desde el selector de columnas.
  *(mrp_planner_dashboard_supplier.py + supplier_analysis_widget.*)*

- 🔴 **Rotura y lección aprendida:** un `cols.push(...)` cerrado con `];` en vez de `);` en
  `unmet_demand_widget.js` pasó `node --check` (modo script) pero rompió como **ES module**
  (lo que usa Odoo), abortando la generación de `web.assets_backend` → 0 attachments → todo el
  backend en blanco. El error de concurrencia de `ir_attachment` en odoo.sh era secundario.
  Desde entonces los `.js` se validan como ES module (`node --input-type=module --check`).

Documentación (`README.md`, `docs/ARQUITECTURA.md`, `docs/docs.md`, `docs/formulas.md`) actualizada.

## Demanda insatisfecha: filtros cruzados, barra única y pulido de UX (2026-09-17)

**Contexto.** Rama `18.0-dev-kpis`, `odoo_mrp_planner` v18.0.12.48.0. Tanda de UX sobre el panel de demanda insatisfecha (frontend + parámetro `cross_filters` y método `get_unmet_family_universe` de lectura en el backend).

- ✅ **Filtros cruzados cliente/producto/familia (`cross_filters`):** acotan cards + tabla por una entidad distinta a la dimensión agrupada (ej. ver por **producto** acotado a un **cliente**). Backend: `get_unmet_demand_data(..., cross_filters)` agrega al dominio de líneas `order_id.partner_id child_of`, `product_id =`, `product_id.categ_id child_of`; recorta las líneas → cards, tabla y KPIs reflejan el subconjunto. Al cambiar la dimensión agrupada se descarta el cruce que pasaría a ser el agrupador.
  - **Decisión (control):** autocompletar tipo Odoo (`name_search`). Cliente y producto buscan sobre el **maestro completo**; **familia se acota al universo de análisis** del período (categorías de las líneas confirmadas, vía `get_unmet_family_universe`), para no ofrecer categorías sin demanda. El `PlannerSearchBar` cachea la source por key pero lee la def vigente, así el dominio de familia se actualiza al cambiar el período sin reiniciar el input.
  - **Decisión (ubicación) — corrección tras feedback:** el primer intento los puso como **inputs sueltos** en la barra de herramientas (quedó desprolijo). Se rehízo integrándolos en la **barra de búsqueda única compartida** (`PlannerSearchBar`), como el resto de los paneles: sección "Cruzar con" en el dropdown + chips en la barra + limpieza en "Borrar todo". El soporte quedó **reutilizable** en `PlannerSearchBar` (props `crossDefs`/`crossValues`/`onCrossSet`/`onCrossRemove`), disponible para cualquier panel.
- ✅ **Cards arriba de la barra de filtros** en la sección inferior (antes: filtros y luego cards). La barra de filtros queda siempre visible aunque no haya datos.
- ✅ **Toggle "Solo faltantes" = switch real** (Bootstrap `form-switch`, activado por defecto), en vez del botón que alternaba texto "Todas ↔ Solo con faltante". Mapea al `include_all` invertido del RPC.
- ✅ **Columna "Situación" — frases reescritas:** unificadas a "Estos productos…", `Falla de entrega` sin el remate técnico. (La lógica ya era la entregabilidad histórica de `formulas.md` 4.13/4.14; se corrigió la deriva de `README.md`/`docs.md`, que todavía describían el viejo diagnóstico Crónico/Sin stock/Fulfillment/OK.)
- ↪️ **No tocado:** el gráfico superior conserva sus filtros propios e independientes (los cross-filters aplican solo a cards + tabla). Se descartó sumar series al gráfico inline de entregabilidad (evaluado y pospuesto).

Documentación (`README.md`, `docs/ARQUITECTURA.md`, `docs/docs.md`) actualizada; `formulas.md` ya estaba al día.

## Base de salida (factura) + fix pronóstico de quiebres + columna lead time en planificación (2026-11-24)

**Contexto.** Rama `18.0-dev`. Tres cambios independientes sobre `odoo_mrp_planner` (Clientes, Gerencia, Forecast, quiebres) y `odoo_mrp_planner_scheduling` (panel de planificación).

- ✅ **Base de salida (`customer_exit_basis`, default `packing`):** un único ajuste en Ajustes → Ventas → "Análisis de clientes — Medición" → grupo "Base de salida (cumplimiento y lead time)" define qué evento cuenta como "salida física". Dos opciones: **Embalaje** (orden de entrega validada — `qty_delivered` / `date_done`, comportamiento histórico) o **Factura** (candado real de salida; el remito se imprime desde la factura — `qty_invoiced` / `invoice_date`).
  - **Decisión (no casar entregas con facturas):** un pedido tiene N entregas y N facturas, y Odoo no guarda correspondencia a nivel de unidades. En vez de reconciliar los dos flujos (pegado FIFO frágil), se cambia la **unidad de medida** del indicador: `qty_invoiced` es el gemelo nativo de `qty_delivered` por línea; lead time / puntualidad iteran las **facturas posteadas** (igual que antes iteraban las órdenes de entrega).
  - **Alcance (re-base con base factura):** Tasa de cumplimiento (cliente), Lead time de entrega (3 métodos), Puntualidad / % a tiempo, Precio promedio entregado, Demanda insatisfecha (%, pendiente, drills), más los campos de línea `delivery_status`/`unmet_qty`/`unmet_amount` (basis-aware, recálculo diferido). Forecast: card "Cumplimiento de demanda" y "Tasa de cumplimiento" (vía `_so_demand_delivered_by_product`). Gerencia: numerador de la Tasa de servicio del Resumen diario (panel + PDF del mail); "pedidos trabajados" = pedidos con ≥1 factura posteada en el período.
  - **Setting único que gobierna las tres zonas (Clientes + Gerencia + Forecast)** para que no diverjan — la Tasa de servicio de Gerencia sale por mail a diario y es prima hermana del cumplimiento de Ventas.
  - **NO se tocan:** el "entregado por mes de ENTREGA" del Forecast (`del_data`, precisión de pronóstico, siempre física), Despachos y Facturado de Gerencia, % físico / Tasa física, e Inventario (Tasa de entrega por eslabón).
  - **Caveat:** `qty_invoiced` **netea notas de crédito** (una NC de ajuste de precio baja la "salida" sin devolución física); consistente con el Facturado de Gerencia, que ya netea NC. El CRM hereda la base automáticamente (reúsa el análisis de clientes).
  - **Reorg de Ajustes → Ventas:** la sección "Análisis de clientes" se partió en 3 grupos — "Medición (base, métodos y umbrales)", "Valorización y segmentación" y "Demanda insatisfecha — Antigüedad del pendiente".
  - **Terminología:** en textos nuevos "orden de entrega" (no "remito") para el picking de salida; "remito" se reserva al documento impreso desde la factura. Etiqueta "primera entrega" → "primera salida".

- ✅ **Fix pronóstico de quiebres de stock:** la columna "Pronóstico" tomaba el `qty_forecast` del punto de reorden (atado a su ubicación exacta), que ignoraba lo entrante destinado a otras sub-ubicaciones del depósito y daba valores errados (p. ej. −687 en vez de 913). Ahora usa `virtual_available` del producto en el **mismo ámbito de ubicaciones** (`child_of`) que el Stock actual — igual que el "Pronosticado" nativo de Odoo (a mano + entrante − saliente).

- ✅ **Columna "Lead time (días)" en el panel de planificación** (`odoo_mrp_planner_scheduling`, visible por defecto): expone el plazo que el motor ya consideraba para cada artículo en el stock objetivo, con etiqueta de origen — Producción (Plazo de fabricación + Días para preparar la OF de la BOM), Compra-venta (proveedor preferido) u Origen (tipo de origen, respaldo).

## Entregado físico unificado — fuente única de "entregado" entre paneles (2026-12-02)

**Contexto.** Rama `18.0-dev`. El mismo producto daba un "entregado" distinto en cada panel: el gráfico de ventas por producto contaba el despacho físico real por fecha de salida (sin atar al pedido), mientras que el Panel de ventas (Forecast, card "Cumplimiento de demanda") y Demanda insatisfecha lo derivaban del pedido —movimientos con `picking_id.sale_id` del período, o el `qty_delivered` de la línea— y perdían las salidas (remitos/facturas) cuyas órdenes de venta fueron borradas. Resultado: números que no reconciliaban entre sí ni con el detalle.

- ✅ **Fuente única `_entregado_fisico_por_producto` (en `mrp_planner_dashboard_forecast.py`):** despacho real a cliente de la ventana, por producto, cliente (casa matriz) y mes de SALIDA. NO se ata al pedido (`sale_id`), así entran las salidas de OV borradas; puede superar la demanda. Respeta la base de salida (§4.0): embalaje → `stock.move.line` done saliente por fecha de entrega; factura → `account.move.line` `out_invoice` posteada por `invoice_date` (sin filtro de empresa ni link a OV viva). Es la misma lógica/dominio que el gráfico de ventas por producto.
- ✅ **Panel de ventas (Forecast), card "Cumplimiento de demanda" y "Tasa de cumplimiento":** `_so_demand_delivered_by_product` ahora arma el cumplimiento desde la fuente única (por mes de salida), en vez de los movimientos atados a `sale_id`. Los drill-downs de esas cards pasaron a filtrar por fecha de salida (`date`), sin `sale_id` (antes `picking_id.sale_id.date_order`).
- ✅ **Demanda insatisfecha, "Entregado" / "Cumplimiento %" / "Pendiente":** el entregado sale de la fuente única. Como el físico no está atado a la línea, el despacho de cada producto se **reparte entre sus líneas de pedido en proporción a lo pedido** (ratio uniforme por producto), preservando toda la maquinaria de valorización, antigüedad y entregabilidad. La base del prorrateo es la demanda **global** del producto (sin los filtros cruzados), para que un filtro por cliente reciba su proporción del físico global y no el total.
- ✅ **Pendiente topeado en 0 POR LÍNEA** (no a nivel entidad): una sobre-entrega de una línea no compensa el faltante de otra. Así el total de Pendiente es invariante a la dimensión de agregación y la columna Pendiente de la tabla siempre suma la card.
- **Decisión (tensión aceptada):** la Demanda nace del pedido y el Entregado del despacho físico. Por diseño el entregado puede superar la demanda (tasa > 100 %) y una salida sin pedido vigente puede no tener línea que mostrar en el drill (la lista nativa de líneas reconcilia al dato por-pedido, no al total físico). Es explicable y se documenta en tooltips y §4.11.
- **NO se tocan:** el "entregado por mes de ENTREGA" del Forecast (`del_data`, precisión de pronóstico, siempre física), el **Análisis de clientes** (su "Cumplimiento de demanda" por cliente sigue por `qty_delivered`/`qty_invoiced` de la línea, respetando la base de salida: es una métrica per-cliente, atribuible al pedido, que alimenta precio promedio y lead time) e Inventario.

## Entregado físico unificado — fase 2: consistencia bajo base factura + neteo de NC (2026-12-02)

**Contexto.** Rama `18.0-dev`. La fase 1 unificó el entregado de la card "Cumplimiento de demanda" (Panel de ventas) y de Demanda insatisfecha en `_entregado_fisico_por_producto` (respeta la base de salida). Pero dos superficies más de "entregado" seguían hardcodeadas a la salida física (ignoraban la base): el **gráfico "ventas por producto"** y la **columna "Entregado" del detalle mensual del forecast**. Con base factura, la card (facturado) no cuadraba con esas dos (físico) → reaparecía el "card ≠ detalle".

- ✅ **Gráfico "ventas por producto" (`get_sales_chart_data`, serie "entregado"):** pasa a la fuente única `_entregado_fisico_por_producto` (respeta la base). Con base embalaje da lo mismo que antes (salida física); con base factura da lo facturado.
- ✅ **Columna "Entregado" física del detalle mensual del forecast:** oculta por defecto (sigue en el selector de columnas). La columna visible de entregado del detalle es "Cumplim." (facturado/exit_basis), que ya coincide con la card. El físico (`del_data`) queda solo interno para la **precisión de forecast** (MAPE/WAPE), que debe seguir midiendo forecast vs. entrega física real, independientemente de la base — **NO se tocó**.
- ✅ **Neteo de notas de crédito (base factura):** la rama `invoice` del helper resta las NC que **anulan una factura** (`out_refund` con `reversed_entry_id` seteado), por producto y por `invoice_date` en la ventana. **Decisión:** se restan solo las reversiones/anulaciones (típicamente errores de facturación), NO las NC sueltas por ajuste de precio (que no siempre representan menos unidades). Como todo pasa por el helper, el neteo fluye a card + detalle + ventas por producto + demanda insatisfecha a la vez.
- **Divergencia aceptada (documentada):** el Análisis de clientes usa `qty_invoiced`, que netea TODAS las NC (criterio nativo); la fuente única netea solo reversiones. Coinciden salvo que haya NC de ajuste de precio. Son paneles distintos (per-cliente line-based vs. físico por producto).
- **Resultado:** bajo CUALQUIER base, card "Cumplimiento" = detalle mensual visible = "ventas por producto" = demanda insatisfecha.

## Backlog post-producción

- **Umbrales de % hardcodeados** en forecast/comparativo (95/80 y 90/50) vs. los
  configurables del análisis de clientes — diferencia aceptada por ahora.
- **Umbral `BACKLOG_OLD_DAYS` (15 días)** del diagnóstico de demanda insatisfecha, hoy
  constante — podría hacerse configurable si el cliente lo pide.
- **Benchmarks de OEE hardcodeados** (verde ≥ 85%, amarillo ≥ 60%) — podrían hacerse
  configurables (o leer `oee_target` del centro) si el cliente lo pide.
