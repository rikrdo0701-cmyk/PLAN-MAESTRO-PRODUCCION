(function initPlanningWorkflowCore(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PlanningWorkflowCore = api;
  if (typeof window !== "undefined") window.PlanningWorkflowCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createPlanningWorkflowCore() {
  "use strict";

  function normalize(value) {
    return String(value || "")
      .trim()
      .toUpperCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ");
  }

  function toolList(value) {
    let values = value;
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return [];
      try { values = JSON.parse(text); } catch (_) { values = text.split(/[,+;|]/); }
    }
    if (!Array.isArray(values)) values = [];
    return [...new Set(values.map((item) => String(item || "").trim()).filter(Boolean))];
  }

  function additionalToolEntry(value) {
    if (value && typeof value === "object") {
      return {
        herramental: String(value.herramental || value.tool || "").trim(),
        machine: String(value.machine || value.maquina || "").trim(),
      };
    }
    return { herramental: String(value || "").trim(), machine: "" };
  }

  function additionalToolList(value) {
    let values = value;
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return [];
      try { values = JSON.parse(text); } catch (_) { values = text.split(/[,+;|]/); }
    }
    if (!Array.isArray(values)) values = [];
    const out = [];
    const seen = new Set();
    values.forEach((item) => {
      const entry = additionalToolEntry(item);
      if (!entry.herramental) return;
      const key = `${normalize(entry.herramental)}|${normalize(entry.machine)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(entry.machine ? entry : entry.herramental);
    });
    return out;
  }

  function withTimeout(promise, milliseconds) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`NetSuite no respondio en ${Number(milliseconds) / 1000} segundos`)), milliseconds);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
  }

  function hasPlanningData(state, ots) {
    const requested = new Set((ots || []).map(normalize).filter(Boolean));
    if (!requested.size) return false;
    const available = new Set((state?.operations || []).map((operation) => normalize(operation?.ot)).filter(Boolean));
    return [...requested].every((ot) => available.has(ot));
  }

  function planningOtSyncedAt(state, ot) {
    const key = normalize(ot);
    if (!key) return 0;
    const map = (state?.operationsSyncedAt && typeof state.operationsSyncedAt === "object") ? state.operationsSyncedAt : {};
    const raw = map[key] || map[ot] || "";
    if (Number.isFinite(Number(raw))) return Number(raw);
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function planningOtsWithData(state, ots) {
    const requested = new Set((ots || []).map(normalize).filter(Boolean));
    if (!requested.size) return [];
    const available = new Set((state?.operations || []).map((operation) => normalize(operation?.ot)).filter(Boolean));
    return (ots || []).filter((ot) => available.has(normalize(ot)));
  }

  function planningDataAvailability(state, ots, maxAgeMs) {
    const requested = (ots || []).map(normalize).filter(Boolean);
    const available = new Set((state?.operations || []).map((operation) => normalize(operation?.ot)).filter(Boolean));
    const now = Date.now();
    const ageWindow = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) > 0 ? Number(maxAgeMs) : Number.POSITIVE_INFINITY;
    const availableOts = [];
    const missingOts = [];
    const staleOts = [];
    requested.forEach((ot) => {
      if (!available.has(ot)) {
        missingOts.push(ot);
        return;
      }
      const synced = planningOtSyncedAt(state, ot);
      if (synced <= 0 || now - synced >= ageWindow) staleOts.push(ot);
      else availableOts.push(ot);
    });
    return { availableOts, missingOts, staleOts };
  }

  function markPlanningOtSynced(state, ot, syncedAt) {
    const key = normalize(ot);
    if (!key) return state;
    const stamp = syncedAt || new Date().toISOString();
    const incoming = state.operationsSyncedAt && typeof state.operationsSyncedAt === "object" ? state.operationsSyncedAt : {};
    return { ...(state || {}), operationsSyncedAt: { ...incoming, [key]: stamp } };
  }

  function workOrderSyncAgeMs(state, nowIso) {
    const parsed = Date.parse(String(state?.syncedAt || ""));
    if (!Number.isFinite(parsed)) return Number.POSITIVE_INFINITY;
    const now = Date.parse(String(nowIso || ""));
    const base = Number.isFinite(now) ? now : Date.now();
    return Math.max(0, base - parsed);
  }

  function needsWorkOrderSyncBeforeSchedule(state, nowIso, maxAgeMs) {
    const ageWindow = Number(maxAgeMs);
    if (!Number.isFinite(ageWindow) || ageWindow <= 0) return true;
    return workOrderSyncAgeMs(state, nowIso) >= ageWindow;
  }

  function isHistorical(operation) {
    const status = normalize(operation?.planStatus || operation?.estatus);
    return operation?.historical === true || operation?.isHistorical === true ||
      ["PUBLICADO", "PUBLICADA", "GUARDADO", "GUARDADA", "HISTORICO", "HISTORICA"].includes(status);
  }

  function prepareDraftForReschedule(state, ots) {
    const selected = new Set((ots || state?.selectedOts || []).map(normalize).filter(Boolean));
    const locked = new Set((state?.lockedOts || []).map(normalize).filter(Boolean));
    return {
      ...(state || {}),
      operations: (state?.operations || [])
        .map((operation) => {
          const ot = normalize(operation?.ot);
          const completed = normalize(operation?.planStatus) === "COMPLETADA_PLAN" ||
            normalize(operation?.operationState) === "COMPLETADA";
          const preserved = !selected.has(ot) || isHistorical(operation) || completed;
          if (preserved) return { ...operation };
          // Ancla (fechaInicio + horaInicio) SOLO se conserva si la OT esta bloqueada
          // con candado (lockedOts). DECISION DEL USUARIO 2026-12-23: una OT sin candado
          // pierde sus fechas viejas al regenerar, asi el orden de cola (RULE-ORD-001)
          // define el arranque sin que anclas residuales de planes anteriores reordenen.
          if (locked.has(ot) && String(operation?.fechaInicio || "").trim() && String(operation?.horaInicio || "").trim()) {
            return {
              ...operation,
              needsReschedule: false,
              autoFrozen: false,
            };
          }
          return {
            ...operation,
            fechaInicio: "", horaInicio: "", fechaFin: "", horaFin: "",
            operador: "",
            needsReschedule: false, autoFrozen: false, estatus: "PLAN", planStatus: "PENDIENTE",
          };
        }),
    };
  }

  function filterOperationsByPlanStatus(rows, status) {
    const filter = normalize(status);
    if (filter === "TODAS") return (rows || []).slice();
    const completed = filter === "COMPLETADAS";
    return (rows || []).filter((row) => {
      const stored = (typeof draftViewStatuses === "function" ? draftViewStatuses() : {})[stableOperationCompletionKey(row)];
      const rowCompleted = stored?.status === "COMPLETADA_PLAN" || normalize(row?.planStatus) === "COMPLETADA_PLAN";
      return rowCompleted === completed;
    });
  }

  const GANTT_VIEWS = ["job", "ct", "machine", "operator"];

  function normalizeGanttView(view) {
    const value = String(view || "").trim().toLowerCase();
    return GANTT_VIEWS.includes(value) ? value : "job";
  }

  function isActiveGanttView(current, candidate) {
    return normalizeGanttView(current) === candidate;
  }

  function isMachineGanttOperation(operation) {
    if (!operation || !String(operation.maquina || operation.machine || "").trim()) return false;
    if (!operation.fechaInicio || !operation.horaInicio || !operation.fechaFin || !operation.horaFin) return false;
    const status = normalize(operation.planStatus || operation.estatus);
    if (status === "COMPLETADA_PLAN" || isHistorical(operation)) return false;
    const type = normalize(operation.tipoInsercion);
    if (type === "CAMBIO_HERRAMENTAL") return normalize(operation.generatedBy) === "PLANNER_CORE_V2";
    if (type && type !== "OPERACION") return false;
    return ["5459", "5527"].includes(String(operation.ct || "").trim());
  }

  // --- Vista Maquina: piezas pendientes por trabajo y dobladora (solo lectura) -------------
  // Una fila por operacion de doblado o por cambio de herramental, con las piezas pendientes de
  // su OT. El universo lo decide `isMachineGanttOperation` (+ filtro de completadas que inyecta
  // app.js); aqui solo se arma la fila, se agrupa el mismo trabajo/herramental/maquina y se ordena
  // por fecha y hora. Sin DOM y sin estado global: se prueba con node --test.
  function machineClock(value) {
    const text = String(value || "").trim();
    const match = text.match(/^(\d{1,2})[:.](\d{1,2})(?:[:.](\d{1,2}))?/);
    if (!match) return "";
    const hour = String(Number(match[1])).padStart(2, "0");
    const minute = String(Number(match[2])).padStart(2, "0");
    const second = String(Number(match[3] || 0)).padStart(2, "0");
    return `${hour}:${minute}:${second}`;
  }

  function machinePieces(op, piecesForOt) {
    for (const raw of [op.cantPendiente, op.cantTotal, op.cantidad, op.cant]) {
      if (raw === null || raw === undefined || String(raw).trim() === "") continue;
      const value = Number(raw);
      if (Number.isFinite(value) && value >= 0) return value;
    }
    return Math.max(0, Number((typeof piecesForOt === "function" ? piecesForOt(op.ot) : 0) || 0));
  }

  function machineToolChangeText(op) {
    const to = String(op.toolChangeToHerramental || op.herramental || "").trim();
    const from = String(op.toolChangeFromHerramental || "").trim();
    if (from && to) return `${from} \u2192 ${to}`;
    if (from) return `${from} \u2192 ?`;
    if (to) return `Montaje ${to}`;
    return "Cambio de herramental";
  }

  function machineRowMoment(row) {
    return `${row.fecha || ""}T${machineClock(row.hora) || "00:00:00"}`;
  }

  function compareMachineRows(left, right) {
    return String(machineRowMoment(left)).localeCompare(String(machineRowMoment(right)))
      || String(left.ot || "").localeCompare(String(right.ot || ""), "es", { numeric: true })
      || String(left.herramental || "").localeCompare(String(right.herramental || ""), "es", { numeric: true });
  }

  function machinePlanRows(operations, options = {}) {
    const isCompleted = typeof options.isCompleted === "function" ? options.isCompleted : () => false;
    const piecesForOt = typeof options.piecesForOt === "function" ? options.piecesForOt : () => 0;
    const rows = new Map();
    for (const op of Array.isArray(operations) ? operations : []) {
      if (!isMachineGanttOperation(op)) continue;
      if (isCompleted(op)) continue;
      const maquina = String(op.maquina || op.machine || "").trim();
      if (!maquina) continue;
      const ot = String(op.ot || "").trim();
      const cambio = normalize(op.tipoInsercion) === "CAMBIO_HERRAMENTAL";
      const herramental = String((cambio ? op.toolChangeToHerramental : op.herramental) || op.herramental || "").trim();
      const row = {
        ot,
        fecha: String(op.fechaInicio || "").trim(),
        hora: machineClock(op.horaInicio),
        parte: String(op.parte || "").trim(),
        herramental,
        maquina,
        piezas: cambio ? 0 : machinePieces(op, piecesForOt),
        cambio,
        cambioTexto: cambio ? machineToolChangeText(op) : "",
      };
      const key = `${ot}|${normalize(herramental)}|${normalize(maquina)}|${cambio ? "C" : "O"}`;
      const previous = rows.get(key);
      if (!previous || compareMachineRows(row, previous) < 0) rows.set(key, row);
    }
    return [...rows.values()].sort(compareMachineRows);
  }

  function isOtEligibleForDraft(state, ot) {
    const key = normalize(ot);
    return (state?.selectedOts || []).some((item) => normalize(item) === key);
  }

  function canRemoveSelectedOt(state, ot) {
    const key = normalize(ot);
    const locked = new Set((state?.lockedOts || []).map(normalize).filter(Boolean));
    if (locked.has(key)) {
      return { allowed: false, reason: "Desbloquea la OT antes de retirarla del plan" };
    }
    if (otHasCompletedOperation_(state, key)) {
      return { allowed: false, reason: "La OT tiene operaciones completadas; no se puede mover a backlog" };
    }
    return { allowed: true, reason: "" };
  }

  function otHasCompletedOperation_(state, key) {
    const statuses = state?.operationPlanStatuses || {};
    if (Object.keys(statuses).some((statusKey) => {
      const entry = statuses[statusKey];
      return normalize(entry?.ot) === key && normalize(entry?.status || entry?.planStatus) === "COMPLETADA_PLAN";
    })) return true;
    return Array.isArray(state?.operations) && state.operations.some((op) =>
      normalize(op?.ot) === key && normalize(op?.planStatus) === "COMPLETADA_PLAN");
  }

  function ganttOperationTiming(productiveMinutes, start, end) {
    const productive = Math.max(0, Math.round(Number(productiveMinutes) || 0));
    const startTime = start instanceof Date ? start.getTime() : new Date(start).getTime();
    const endTime = end instanceof Date ? end.getTime() : new Date(end).getTime();
    const elapsed = Number.isFinite(startTime) && Number.isFinite(endTime)
      ? Math.max(0, Math.round((endTime - startTime) / 60000))
      : 0;
    return {
      productiveMinutes: productive,
      elapsedMinutes: elapsed,
      nonOperatingMinutes: Math.max(0, elapsed - productive),
    };
  }

  const GANTT_DAY_MS = 86400000;

  function parseGanttDate(value) {
    const text = String(value || "").trim();
    const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
    const slash = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
    if (slash) {
      const year = Number(slash[3].length === 2 ? `20${slash[3]}` : slash[3]);
      return { year, month: Number(slash[2]), day: Number(slash[1]) };
    }
    const date = new Date(text);
    if (!Number.isNaN(date.getTime())) return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
    return null;
  }

  function parseGanttTime(value) {
    const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})/);
    if (!match) return null;
    return { hour: Number(match[1]), minute: Number(match[2]) };
  }

  function ganttOperationStart(op) {
    if (!op) return null;
    const datePart = parseGanttDate(op.fechaInicio);
    const timePart = parseGanttTime(op.horaInicio);
    if (!datePart || !timePart) return null;
    return new Date(datePart.year, datePart.month - 1, datePart.day, timePart.hour, timePart.minute, 0, 0);
  }

  function ganttStartOfDay(date) {
    const result = new Date(date);
    result.setHours(0, 0, 0, 0);
    return result;
  }

  function ganttAddDays(date, days) {
    const result = new Date(date);
    result.setDate(result.getDate() + days);
    return result;
  }

  function ganttWeekStart(date) {
    const result = ganttStartOfDay(date);
    const day = result.getDay() || 7;
    result.setDate(result.getDate() - day + 1);
    return result;
  }

  function ganttIsCompletedOperation(op) {
    return normalize(op?.planStatus || op?.estatus) === "COMPLETADA_PLAN";
  }

  function ganttPlanWindow(options) {
    const opts = options || {};
    const horizonDays = Math.max(1, Number(opts.horizonDays) || 14);
    let today = opts.today != null ? new Date(opts.today) : new Date();
    if (Number.isNaN(today.getTime())) today = new Date();
    const operations = Array.isArray(opts.operations) ? opts.operations : [];
    const activeStarts = operations
      .map((op) => (ganttIsCompletedOperation(op) || isHistorical(op) ? null : ganttOperationStart(op)))
      .filter(Boolean);
    const configured = parseGanttDate(opts.planStart);
    const todayStart = ganttStartOfDay(today).getTime();
    const configuredStart = configured ? new Date(configured.year, configured.month - 1, configured.day).getTime() : null;
    const earliestStart = activeStarts.length ? Math.min(...activeStarts.map((date) => date.getTime())) : null;
    let base;
    if (configuredStart != null) {
      base = earliestStart != null
        ? Math.min(configuredStart, todayStart, earliestStart)
        : Math.min(configuredStart, todayStart);
    } else {
      base = earliestStart != null ? earliestStart : ganttStartOfDay(ganttWeekStart(today)).getTime();
    }
    const start = ganttStartOfDay(new Date(base));
    return { start, end: ganttAddDays(start, horizonDays - 1) };
  }

  function ganttDayIndex(date, windowStart, horizonDays) {
    const current = ganttStartOfDay(date).getTime();
    const ws = ganttStartOfDay(windowStart).getTime();
    return Math.min(horizonDays - 1, Math.round((current - ws) / GANTT_DAY_MS));
  }

  function ganttCumulativeWorkBefore(date, windowStart, horizonDays, dayWorkMinutes) {
    const dayIndex = ganttDayIndex(date, windowStart, horizonDays);
    const minutesFor = typeof dayWorkMinutes === "function" ? dayWorkMinutes : () => 0;
    let total = 0;
    if (dayIndex < 0) {
      for (let i = dayIndex; i < 0; i++) total += minutesFor(ganttAddDays(windowStart, i));
      total = -total;
    } else {
      for (let i = 0; i < dayIndex; i++) total += minutesFor(ganttAddDays(windowStart, i));
    }
    return { dayIndex, total };
  }

  function ganttTotalWidth(dayWidths, labelWidth) {
    const widths = Array.isArray(dayWidths) ? dayWidths : [];
    const label = Math.max(0, Number(labelWidth) || 0);
    return label + widths.reduce((sum, width) => sum + Math.max(Number(width) || 0, 2), 0);
  }

  const WORK_ORDER_LITE_FIELDS = ["item", "quantity", "builtQuantity", "pendingQuantity", "status", "exists"];
  const WORK_ORDER_PRICE_FIELDS = ["lastSalePrice", "averageSalePrice", "averageSalePriceFrom", "averageSalePriceTo"];

  function normalizeSalePrice(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function normalizedLiteWorkOrder(workOrder) {
    const source = workOrder || {};
    return {
      ...source,
      ot: String(source.ot || source.woFolio || "").trim(),
      item: String(source.item || source.article || source.parte || "").trim(),
      quantity: Number(source.quantity ?? source.cantidad ?? 0),
      builtQuantity: Math.max(0, Number(source.builtQuantity ?? source.quantityBuilt ?? source.cantidadEnsamblada ?? 0)),
      pendingQuantity: Math.max(0, Number(source.pendingQuantity ?? source.cantidadPendiente ?? Math.max(0,
        Number(source.quantity ?? source.cantidad ?? 0) - Number(source.builtQuantity ?? source.quantityBuilt ?? source.cantidadEnsamblada ?? 0)))),
      status: String(source.status || source.estatus || "").trim(),
      exists: source.exists ?? source.existence ?? source.existe ?? true,
      lastSalePrice: normalizeSalePrice(source.lastSalePrice ?? source.precioUltimaVenta),
      averageSalePrice: normalizeSalePrice(source.averageSalePrice ?? source.precioPromedioVenta),
      averageSalePriceFrom: String(source.averageSalePriceFrom || source.precioDesde || "").trim(),
      averageSalePriceTo: String(source.averageSalePriceTo || source.precioHasta || "").trim(),
    };
  }

  function mergeLiteWorkOrder(current, incoming) {
    const normalizedIncoming = normalizedLiteWorkOrder(incoming);
    const normalizedCurrent = normalizedLiteWorkOrder(current);
    const merged = { ...(current || {}), ot: normalizedIncoming.ot };
    for (const field of WORK_ORDER_LITE_FIELDS) merged[field] = normalizedIncoming[field];
    for (const field of WORK_ORDER_PRICE_FIELDS) {
      const incomingValue = normalizedIncoming[field];
      const currentValue = normalizedCurrent[field];
      const incomingPositive = typeof incomingValue === "number" ? incomingValue > 0 : Boolean(String(incomingValue || "").trim());
      merged[field] = incomingPositive ? incomingValue : (currentValue ?? incomingValue);
    }
    return merged;
  }

  function liteWorkOrderChanged(current, incoming) {
    if (!current) return true;
    const normalizedCurrent = normalizedLiteWorkOrder(current);
    const normalizedIncoming = normalizedLiteWorkOrder(incoming);
    return WORK_ORDER_LITE_FIELDS.some((field) => normalizedCurrent[field] !== normalizedIncoming[field]);
  }

  function liteQuantityChanged(current, incoming) {
    if (!current) return false;
    const left = normalizedLiteWorkOrder(current);
    const right = normalizedLiteWorkOrder(incoming);
    return ["quantity", "builtQuantity", "pendingQuantity"].some((field) => left[field] !== right[field]);
  }

  function isOtLockedInState(state, ot) {
    const key = normalize(ot);
    return (state?.lockedOts || []).some((item) => normalize(item) === key);
  }

  function otHasCompletedOperations(state, ot) {
    const key = normalize(ot);
    return (state?.operations || []).some((operation) =>
      normalize(operation?.ot) === key &&
      (isHistorical(operation) || normalize(operation?.planStatus || operation?.estatus) === "COMPLETADA_PLAN")
    );
  }

  function pendingOperationsForOt(state, ot) {
    const key = normalize(ot);
    return (state?.operations || []).filter((operation) =>
      normalize(operation?.ot) === key &&
      !isHistorical(operation) &&
      normalize(operation?.planStatus || operation?.estatus) !== "COMPLETADA_PLAN"
    );
  }

  function operationsRouteSignature(operations) {
    return (operations || [])
      .map((operation) => {
        const secuencia = normalize(String(operation?.secuencia ?? ""));
        const ct = normalize(String(operation?.ct ?? ""));
        const descripcion = normalize(String(operation?.descripcion || operation?.tipoInsercion || ""));
        return secuencia && ct ? [secuencia, ct, descripcion].filter(Boolean).join("|") : "";
      })
      .filter(Boolean)
      .sort()
      .join("\u001e");
  }

  const SMART_SYNC_DECISIONS = {
    BLOCKED: "blocked",
    REVIEW_COMPLETED: "review_completed",
    REVIEW_CHANGED: "review_changed",
    REVIEW_UNSTABLE: "review_unstable",
    UPDATE_CANDIDATE: "update_candidate",
  };

  function classifySmartSyncChange(state, incomingWorkOrders) {
    const source = state || {};
    const selected = new Set((source.selectedOts || []).map(normalize).filter(Boolean));
    const currentByOt = new Map((source.workOrders || []).map((item) => [normalize(item?.ot), item]));
    const byOt = {};
    const counts = {
      unchanged: 0, updated: 0, reviewChanged: 0, reviewCompleted: 0, blocked: 0, reviewUnstable: 0,
    };
    const updateCandidates = [];

    for (const workOrder of (incomingWorkOrders || [])) {
      const normalizedIncoming = normalizedLiteWorkOrder(workOrder);
      const key = normalize(normalizedIncoming.ot);
      if (!key || !selected.has(key)) continue;
      const current = currentByOt.get(key);
      const record = {
        ot: String(normalizedIncoming.ot).trim(),
        current: current ? { ...current } : null,
        incoming: { ...normalizedIncoming },
      };
      if (isOtLockedInState(source, key)) {
        record.decision = SMART_SYNC_DECISIONS.BLOCKED;
        counts.blocked += 1;
      } else if (otHasCompletedOperations(source, key)) {
        record.decision = SMART_SYNC_DECISIONS.REVIEW_COMPLETED;
        counts.reviewCompleted += 1;
      } else if (current && (liteQuantityChanged(current, normalizedIncoming) ||
          normalize(current?.item) !== normalize(normalizedIncoming.item))) {
        record.decision = SMART_SYNC_DECISIONS.REVIEW_CHANGED;
        counts.reviewChanged += 1;
      } else {
        const pending = pendingOperationsForOt(source, key);
        const signature = operationsRouteSignature(pending);
        if (!pending.length || !signature) {
          record.decision = SMART_SYNC_DECISIONS.REVIEW_UNSTABLE;
          counts.reviewUnstable += 1;
        } else {
          record.decision = SMART_SYNC_DECISIONS.UPDATE_CANDIDATE;
          record.signature = signature;
          updateCandidates.push(record);
        }
      }
      byOt[key] = record;
    }
    return { byOt, counts, updateCandidates };
  }

  function finalizeSmartSyncSummary(classification, refreshResults) {
    const counts = { ...(classification?.counts || {}) };
    for (const record of classification?.updateCandidates || []) {
      const key = normalize(record.ot);
      const refresh = refreshResults?.[key];
      if (refresh?.changed) counts.updated = (counts.updated || 0) + 1;
      else counts.unchanged = (counts.unchanged || 0) + 1;
    }
    return counts;
  }

  function smartSyncSummaryMessage(counts) {
    const c = counts || {};
    const review = Number(c.reviewChanged || 0) + Number(c.reviewUnstable || 0);
    return [
      `${Number(c.unchanged || 0)} OTs sin cambios`,
      `${Number(c.updated || 0)} actualizadas`,
      `${review} con ruta/cantidad distinta (revisar)`,
      `${Number(c.blocked || 0)} bloqueadas`,
      `${Number(c.reviewCompleted || 0)} con completadas`,
    ].join(", ");
  }

  const PLANNING_ROUTE_FIELDS = [
    "id", "num", "ot", "parte", "descripcion", "contenido", "fechaReq", "cantTotal", "secuencia", "ct",
    "cantPendiente", "tiempoCiclo", "tiempoSetup", "tiempoProd", "tiempoFallback", "tipoInsercion",
  ];

  function mergeOtRouteOperation(remoteOperation, existingOperation) {
    if (!existingOperation) return { ...(remoteOperation || {}) };
    const route = {};
    PLANNING_ROUTE_FIELDS.forEach((field) => {
      if (Object.hasOwn(remoteOperation, field)) route[field] = remoteOperation[field];
    });
    const merged = { ...existingOperation, ...route };
    if (existingOperation && String(existingOperation?.id || "").trim()) {
      merged.id = existingOperation.id;
    }
    if (remoteOperation?.tiempoFallback !== true) delete merged.tiempoFallback;
    return merged;
  }

  function mergeOtRouteOperations(remoteOperations, existingOperations) {
    const existing = (existingOperations || []).filter(Boolean);
    const preserved = existing.filter((operation) =>
      isHistorical(operation) ||
      normalize(operation?.planStatus || operation?.estatus) === "COMPLETADA_PLAN" ||
      normalize(operation?.tipoInsercion) === "CAMBIO_HERRAMENTAL"
    );
    const matchable = existing.filter((operation) => normalize(operation?.tipoInsercion) !== "CAMBIO_HERRAMENTAL");
    const existingBySequence = new Map();
    const existingByCt = new Map();
    matchable.forEach((operation) => {
      const sequenceKey = [normalize(operation?.ot), String(operation?.secuencia ?? "").trim()].join("|");
      const ctKey = [normalize(operation?.ot), String(operation?.ct ?? "").trim().toUpperCase()].join("|");
      if (sequenceKey && !existingBySequence.has(sequenceKey)) existingBySequence.set(sequenceKey, operation);
      if (ctKey && !existingByCt.has(ctKey)) existingByCt.set(ctKey, operation);
    });
    const merged = (remoteOperations || []).map((operation) => {
      const sequenceKey = [normalize(operation?.ot), String(operation?.secuencia ?? "").trim()].join("|");
      const ctKey = [normalize(operation?.ot), String(operation?.ct ?? "").trim().toUpperCase()].join("|");
      const existingOperation = existingBySequence.get(sequenceKey) || existingByCt.get(ctKey);
      return mergeOtRouteOperation(operation, existingOperation);
    });
    return { preserved, merged };
  }

  function compareWorkOrderLite(currentState, incomingWorkOrders) {
    const state = currentState || {};
    const selected = new Set((state.selectedOts || []).map(normalize).filter(Boolean));
    const currentByOt = new Map((state.workOrders || []).map((item) => [normalize(item?.ot), item]));
    const incoming = (incomingWorkOrders || []).map(normalizedLiteWorkOrder).filter((item) => normalize(item.ot));
    const incomingKeys = new Set(incoming.map((item) => normalize(item.ot)));
    const direct = [];
    const plannedQuantityChanges = [];
    const nextWorkOrders = [];

    for (const item of incoming) {
      const key = normalize(item.ot);
      const current = currentByOt.get(key);
      const merged = mergeLiteWorkOrder(current, item);
      nextWorkOrders.push(merged);
      if (current && selected.has(key) && liteQuantityChanged(current, item)) {
        plannedQuantityChanges.push({ ot: item.ot, current: { ...current }, incoming: { ...merged } });
      } else if (!current || liteWorkOrderChanged(current, item)) {
        direct.push({ ot: item.ot, current: current ? { ...current } : null, incoming: { ...merged } });
      }
    }

    const plannedClosed = (state.workOrders || [])
      .filter((item) => selected.has(normalize(item?.ot)) && !incomingKeys.has(normalize(item?.ot)))
      .map((item) => ({ ot: String(item.ot || "").trim(), current: { ...item }, incoming: null }));
    return { direct, plannedQuantityChanges, plannedClosed, nextWorkOrders };
  }

  function applyConfirmedWorkOrderChanges(state, comparison, decisions) {
    const source = state || {};
    const result = {
      ...source,
      workOrders: (comparison?.nextWorkOrders || []).map((item) => ({ ...item })),
      operations: (source.operations || []).map((item) => ({ ...item })),
      workOrderSyncWarnings: (source.workOrderSyncWarnings || []).map((item) => ({ ...item })),
    };
    const accepted = new Set((decisions?.acceptQuantityOts || []).map(normalize));
    const removed = new Set((decisions?.removeClosedOts || []).map(normalize));
    const kept = new Set((decisions?.keepClosedOts || []).map(normalize));
    const replaceWorkOrder = (workOrder) => {
      const key = normalize(workOrder?.ot);
      result.workOrders = result.workOrders.filter((item) => normalize(item?.ot) !== key);
      result.workOrders.push({ ...workOrder });
    };
    const warn = (ot, type, details = {}) => result.workOrderSyncWarnings.push({
      ot: String(ot || "").trim(), type, createdAt: new Date().toISOString(), ...details,
    });

    for (const change of comparison?.plannedQuantityChanges || []) {
      const key = normalize(change.ot);
      if (!accepted.has(key)) {
        replaceWorkOrder(change.current);
        warn(change.ot, "QUANTITY_REJECTED", { current: { ...change.current }, incoming: { ...change.incoming } });
        continue;
      }
      replaceWorkOrder(change.incoming);
      result.draftNeedsReschedule = true;
      let lockedIncompatibility = false;
      result.operations = result.operations.map((operation) => {
        if (normalize(operation?.ot) !== key || !isPendingDraftOperation(operation)) return operation;
        if (operation.locked === true) {
          lockedIncompatibility = true;
          return operation;
        }
        return {
          ...operation,
          fechaInicio: "", horaInicio: "", fechaFin: "", horaFin: "",
          needsReschedule: true,
        };
      });
      if (lockedIncompatibility) warn(change.ot, "LOCKED_INCOMPATIBILITY", { incoming: { ...change.incoming } });
    }

    for (const closed of comparison?.plannedClosed || []) {
      const key = normalize(closed.ot);
      if (!removed.has(key)) {
        replaceWorkOrder(closed.current);
        warn(closed.ot, "CLOSED_KEPT", { explicit: kept.has(key), current: { ...closed.current } });
        continue;
      }
      const completed = result.operations.filter((operation) => normalize(operation?.ot) === key && !isPendingDraftOperation(operation));
      Object.assign(result, removeOtFromDraft(result, closed.ot));
      result.operations = [
        ...result.operations.filter((operation) => normalize(operation?.ot) !== key),
        ...completed,
      ];
      result.workOrders = result.workOrders.filter((item) => normalize(item?.ot) !== key);
      result.draftNeedsReschedule = true;
    }
    return result;
  }

  function schedulingSelectedOts(state, exclude = []) {
    const denied = new Set((Array.isArray(exclude) ? exclude : []).map(normalize).filter(Boolean));
    const closed = new Set((state?.workOrderSyncWarnings || [])
      .filter((warning) => normalize(warning?.type) === "CLOSED_KEPT")
      .map((warning) => normalize(warning?.ot)));
    return (state?.selectedOts || []).filter((ot) => {
      const key = normalize(ot);
      return Boolean(key) && !denied.has(key) && !closed.has(key);
    });
  }

  function removeOtFromDraft(state, ot) {
    const key = normalize(ot);
    const without = (items) => (items || []).filter((item) => normalize(item) !== key);
    const preparedPlanningByOt = { ...(state?.preparedPlanningByOt || {}) };
    Object.keys(preparedPlanningByOt).forEach((item) => { if (normalize(item) === key) delete preparedPlanningByOt[item]; });
    const selectedOperation = (state?.operations || []).find((operation) => String(operation?.id || "") === String(state?.selectedOperationId || ""));
    return {
      ...(state || {}),
      selectedOts: without(state?.selectedOts),
      lockedOts: without(state?.lockedOts),
expandedOts: without(state?.expandedOts),
      preparedPlanningByOt,
      _pendingAddOt: normalize(state?._pendingAddOt) === key ? undefined : state?._pendingAddOt,
      _pendingAddOtSnapshot: Array.isArray(state?._pendingAddOtSnapshot) ? without(state._pendingAddOtSnapshot) : state?._pendingAddOtSnapshot,
      _locallyAddedDraftOts: without(state?._locallyAddedDraftOts),
      _locallyEditedOtConfigurations: without(state?._locallyEditedOtConfigurations),
      selectedDetailOt: normalize(state?.selectedDetailOt) === key ? "" : state?.selectedDetailOt,
      selectedOperationId: normalize(selectedOperation?.ot) === key ? "" : state?.selectedOperationId,
      draftVersionId: "",
      operations: (state?.operations || []).map((operation) => {
        if (normalize(operation?.ot) !== key) return operation;
        if (!isPendingDraftOperation(operation) || isHistorical(operation)) return { ...operation, locked: false };
        return {
          ...operation,
          locked: false,
          autoFrozen: false,
          needsReschedule: true,
          fechaInicio: "",
          horaInicio: "",
          fechaFin: "",
          horaFin: "",
          operador: "",
          estatus: "PLAN",
          planStatus: "PENDIENTE",
        };
      }),
      lastSchedule: state?.lastSchedule ? {
        ...state.lastSchedule,
        scheduledOts: without(state.lastSchedule.scheduledOts),
      } : state?.lastSchedule,
    };
  }

  function setDraftOperationCompletion(operation, completed, timestamp = "") {
    const next = { ...(operation || {}), planStatus: completed ? "COMPLETADA_PLAN" : "PENDIENTE" };
    if (completed) next.completedAt = timestamp || new Date().toISOString();
    else delete next.completedAt;
    return next;
  }

  function isPendingDraftOperation(operation) {
    return normalize(operation?.planStatus) !== "COMPLETADA_PLAN";
  }

  function isPublishedPlanSnapshot(snapshot) {
    return normalize(snapshot?.status || snapshot?.planStatus) === "PUBLICADO" || Boolean(String(snapshot?.publishedAt || "").trim());
  }

  function operationalPlanOptions(snapshots) {
    return [
      { id: "draft", name: "Borrador", status: "BORRADOR" },
      ...(snapshots || []).filter(isPublishedPlanSnapshot),
    ];
  }

  function stableOperationCompletionKey(operation) {
    if (normalize(operation?.tipoInsercion) === "CAMBIO_HERRAMENTAL") return null;
    return `OP|${normalize(operation?.ot)}|${Number(operation?.secuencia || 0)}|${normalize(operation?.ct || "SIN_CT")}`;
  }

  // statusesOverride permite pasarle el mapa combinado de draftViewStatuses() (que incluye
  // publishedPlanStatuses del origin activo) en vez de state.operationPlanStatuses solo. Sin ese
  // parametro, normalizeState no podria usar esta funcion porque necesita el mapa combinado.
  function operationPlanStatusEntry(state, operation, statusesOverride) {
    const statuses = statusesOverride || state?.operationPlanStatuses;
    if (!statuses || !operation) return null;
    const rows = Array.isArray(statuses) ? statuses : Object.values(statuses);
    const key = stableOperationCompletionKey(operation);
    const operationId = String(operation?.id || "").trim();
    const direct = key && (statuses[key] || rows.find((item) => String(item?.key || item?.completionKey || "") === key));
    if (direct) return direct;
    return rows.find((item) => {
      if (operationId && String(item?.operationId || "").trim() === operationId) return true;
      return normalize(item?.ot) === normalize(operation?.ot) &&
        Number(item?.sequence ?? item?.secuencia ?? 0) === Number(operation?.secuencia || 0) &&
        normalize(item?.ct || "SIN_CT") === normalize(operation?.ct || "SIN_CT");
    }) || null;
  }

  function isCompletedDraftOperation(state, operation) {
    const entry = operationPlanStatusEntry(state, operation);
    return !isPendingDraftOperation(operation) ||
      normalize(entry?.status || entry?.planStatus) === "COMPLETADA_PLAN";
  }

  function operationLeafId(value) {
    const match = String(value || "").trim().match(/(\d+)\s*$/);
    return match ? match[1] : "";
  }

  function reconcileOperationPlanStatuses(state) {
    const statuses = state?.operationPlanStatuses;
    if (!statuses || typeof statuses !== "object") return statuses;
    const operations = Array.isArray(state?.operations) ? state.operations : [];
    const byOt = new Map();
    for (const op of operations) {
      const ot = normalize(op?.ot);
      if (!ot) continue;
      if (!byOt.has(ot)) byOt.set(ot, []);
      byOt.get(ot).push(op);
    }
    const byStableKey = new Map();
    const byId = new Map();
    const byLeafId = new Map();
    for (const op of operations) {
      const key = stableOperationCompletionKey(op);
      if (key) byStableKey.set(key, op);
      const id = String(op?.id || "").trim();
      if (id) {
        byId.set(normalize(id), op);
        const leaf = operationLeafId(id);
        if (leaf && !byLeafId.has(leaf)) byLeafId.set(leaf, op);
      }
    }
    const rows = Array.isArray(statuses) ? statuses : Object.values(statuses);
    const out = {};
    for (const entry of rows) {
      const rawKey = String(entry?.key || entry?.completionKey || "").trim();
      if (!rawKey) continue;
      const type = normalize(entry?.type || entry?.tipo);
      if (type === "TOOL_CHANGE" || rawKey.indexOf("TOOL_CHANGE|") === 0) {
        out[rawKey] = entry;
        continue;
      }
      const ot = normalize(entry?.ot);
      const otLoaded = Boolean(ot) && byOt.has(ot);
      let operation = null;
      if (rawKey.indexOf("OP|") === 0) {
        operation = byStableKey.get(rawKey) || null;
        if (!operation && rawKey.indexOf("|", 3) === -1) {
          operation = byId.get(normalize(rawKey.slice(3))) ||
            byLeafId.get(operationLeafId(rawKey.slice(3))) || null;
        }
      }
      if (!operation && String(entry?.operationId || "").trim()) {
        const entryId = String(entry.operationId || "").trim();
        operation = byId.get(normalize(entryId)) ||
          byLeafId.get(operationLeafId(entryId)) || null;
      }
      if (!operation && otLoaded) {
        const seq = Number(entry?.sequence ?? entry?.secuencia ?? 0);
        const ct = normalize(entry?.ct || "SIN_CT");
        operation = byOt.get(ot).find((op) =>
          Number(op?.secuencia || 0) === seq && normalize(op?.ct || "SIN_CT") === ct) || null;
      }
      if (operation) {
        const canonical = stableOperationCompletionKey(operation);
        out[canonical] = {
          ...entry,
          key: canonical,
          ot: String(operation?.ot || "").trim(),
          sequence: Number(operation?.secuencia || 0),
          ct: String(operation?.ct || "").trim(),
          operationId: String(operation?.id || "").trim(),
        };
        continue;
      }
      if (otLoaded) continue;
      out[rawKey] = entry;
    }
    return out;
  }

  // DECISION DEL USUARIO 2026-11-10 (OT 3608, seq 1 "3OTD : CORTE DE TUBO"): una operacion
  // COMPLETADA en el plan no desaparece del borrador mientras su OT este FIJA.
  //
  // MEDIDO 2026-11-10 en produccion: `draftExportOperations` excluia toda operacion completada, asi
  // que el borrador guardado tenia 12 de las 13 filas de la OT 3608 (faltaba `ns-31209`) y el
  // rescate de arranque borraba del espejo la fila que Supabase SI tenia. La operacion quedaba
  // atrapada fuera del plan: no se veia en "Detalle de OT" ni se podia reabrir.
  //
  // LA REGLA, tal como la fijo el usuario:
  //   - OT FIJA (`lockedOts`): la operacion completada SIGUE en el borrador, marcada completada y
  //     sin consumir tiempo (el motor ya la ignora; ver planner-core filterExcludedOperations y
  //     `minutes` en getPriorityJobs).
  //   - OT DESBLOQUEADA: si la operacion ya estaba completada antes, sale del plan; no se arrastra.
  function draftExportOperations(state) {
    const scope = Array.isArray(state?.lastSchedule?.scheduledOts)
      ? state.lastSchedule.scheduledOts
      : state?.selectedOts;
    const selected = new Set((scope || []).map(normalize));
    return (state?.operations || []).filter((operation) => {
      if (!selected.has(normalize(operation?.ot))) return false;
      if (isHistorical(operation)) return false;
      if (!Boolean(operation?.fechaInicio && operation?.fechaFin)) return false;
      if (isCompletedDraftOperation(state, operation)) return isOtLockedInState(state, operation?.ot);
      return true;
    });
  }

  function draftScheduledOperations(state) {
    const scope = Array.isArray(state?.lastSchedule?.scheduledOts)
      ? state.lastSchedule.scheduledOts
      : state?.selectedOts;
    const selected = new Set((scope || []).map(normalize).filter(Boolean));
    return (state?.operations || []).filter((operation) =>
      selected.has(normalize(operation?.ot)) &&
      !isHistorical(operation) &&
      Boolean(operation?.fechaInicio && operation?.fechaFin));
  }

  function pruneDraftToOpenWorkOrders(state, workOrders) {
    const open = new Set((workOrders || []).map((item) => normalize(item?.ot)).filter(Boolean));
    const keep = (items) => (items || []).filter((ot) => open.has(normalize(ot)));
    return {
      ...(state || {}),
      selectedOts: keep(state?.selectedOts),
      lockedOts: keep(state?.lockedOts),
      expandedOts: keep(state?.expandedOts),
      lastSchedule: state?.lastSchedule ? {
        ...state.lastSchedule,
        scheduledOts: keep(state.lastSchedule.scheduledOts),
      } : state?.lastSchedule,
    };
  }

  function compactClosedWorkOrder(workOrder, operations, closedDetectedAt) {
    const scheduled = (operations || []).flatMap((operation) => [
      scheduleTimestamp(operation?.fechaInicio, operation?.horaInicio),
      scheduleTimestamp(operation?.fechaFin, operation?.horaFin),
    ]).filter(Boolean).sort();
    const scheduledStart = scheduled[0] || String(workOrder?.scheduledStart || workOrder?.fechaInicio || "");
    const scheduledEnd = scheduled[scheduled.length - 1] || String(workOrder?.scheduledEnd || workOrder?.fechaFin || "");
    const quantityValue = Number(workOrder?.quantity ?? workOrder?.cantidad ?? 0);
    const builtValue = Number(workOrder?.builtQuantity ?? workOrder?.quantityBuilt ?? 0);
    const builtQuantity = Number.isFinite(builtValue) ? Math.max(0, builtValue) : 0;
    const pendingValue = Number(workOrder?.pendingQuantity);
    const pendingQuantity = Number.isFinite(pendingValue)
      ? Math.max(0, pendingValue)
      : (Number.isFinite(quantityValue) && quantityValue > 0 ? Math.max(0, quantityValue - builtQuantity) : 0);
    return {
      ot: String(workOrder?.ot || "").trim(),
      item: String(workOrder?.item || workOrder?.article || workOrder?.parte || "").trim(),
      quantity: quantityValue,
      builtQuantity,
      pendingQuantity,
      scheduledStart,
      scheduledEnd,
      weekStart: scheduledStart ? mondayIso(scheduledStart) : "",
      finalStatus: "CERRADA",
      closedDetectedAt,
    };
  }

  function scheduleTimestamp(date, time) {
    const day = String(date || "").trim();
    if (!day) return "";
    if (day.includes("T")) return new Date(day).toISOString();
    const clock = String(time || "").trim() || "00:00";
    const value = new Date(`${day}T${clock}:00Z`);
    return Number.isNaN(value.getTime()) ? "" : `${day}T${clock}:00Z`;
  }

  function withoutOtKeyedValues(values, closed) {
    return Object.fromEntries(Object.entries(values || {}).filter(([key]) => !closed.has(normalize(key))));
  }

  function compactPublishedPlanStatuses(source, keep) {
    const isKeep = typeof keep === "function" ? keep : () => true;
    return Object.fromEntries(Object.entries(source.publishedPlanStatuses || {})
      .map(([origin, rows]) => [
        origin,
        Object.fromEntries(Object.entries(rows || {})
          .filter(([, status]) => isKeep(status?.ot))
          .map(([key, status]) => [key, { ...status }])),
      ])
      .filter(([, rows]) => Object.keys(rows).length > 0));
  }

  // ESTADOS DE UNA OT QUE NO VINO EN EL PAYLOAD (RULE-OT-049).
  //
  // QUE PASABA. reconcileActiveWorkOrders Armaba el conjunto de "cerradas" como
  // `candidates.filter(ot => !active.has(ot))`, o sea: toda OT que no venía en el payload se
  // declaraba CERRADA, sin más evidencia, y se podaba de workOrders, selectedOts, lockedOts,
  // expandedOts, operations, operationPlanStatuses, otConfigurations, preparedPlanningByOt y
  // lastSchedule, en silencio y sin reversión (después se persiste en CONFIG). Eso es
  // exactamente lo que el usuario pidió evitar: perder OTs por lo que sea que no sea un
  // cierre.
  //
  // POR QUE LA AUSENCIA NO ES EVIDENCIA. El payload es un RESTlet con onlyOpen:true y encima
  // con filtros que descartan filas (folio vacío en PP_buildWorkOrderCatalog_, operaciones
  // placeholder, PP_belongsToPlant_ por folio que no mapea). Cualquiera de esos puede hacer
  // que una OT abierta no aparezca, y el código lo leía como cierre. Medido el 2026-09-26: 17
  // OTs salieron de las listas el 23-sep a las 15:32:40, las 17 EN EL MISMO SEGUNDO, que es
  // la firma de un solo sync y no de 17 cierres; 14 de las 17 seguían con operaciones vivas.
  //
  // QUE SE HACE AHORA. Tres capas, de la evidencia mas fuerte a la mas debil:
  //  1. EVIDENCIA POSITIVA -> cierre inmediato. O el payload trae la OT con exists === false
  //     (el campo ya lo normalizaba normalizedLiteWorkOrder y NUNCA se leia), o su estatus
  //     dice explícitamente cerrada/cancelada. Un cierre real de NetSuite entra por aquí y se
  //     comporta igual que antes.
  //  2. AUSENCIA SIN EVIDENCIA -> NO SE PODA. La OT se queda en todas las listas y se anota
  //     en unconfirmedWorkOrders. Hace falta que falle OTRAS VEZ en una sincronización
  //     posterior para darla por cerrada. Un payload truncado se autocura: la siguiente
  //     sincronización la trae y la marca se borra.
  //  3. CAÍDA MASIVA -> el payload se toma por lectura incompleta y no se marca NADA. Si en
  //     una sincronización desaparece más de UNCONFIRMED_MASS_RATIO de las OTs vivas, no es
  //     que se cerraron casi todas: es que el payload vino incompleto. Se conserva todo y se
  //     avisa, para que nadie pierda 200 OTs por una lectura a medias.
  const UNCONFIRMED_MASS_RATIO = 0.2;   // 20% de las OTs vivas en una sola sincronizacion
  const UNCONFIRMED_MIN_RELEVANT = 20;   // por debajo de este numero el ratio no significa nada
  const CLOSED_STATUS_WORDS = ["CERRAD", "CLOSED", "COMPLET", "COMPLETAD", "CANCELAD", "CANCELED", "CANCELLED"];

  function hasExplicitClosedStatus(status) {
    const normalized = String(status || "").trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (!normalized) return false;
    return CLOSED_STATUS_WORDS.some((word) => normalized.includes(word));
  }

  function normalizeUnconfirmedMap(source) {
    const out = {};
    for (const [key, value] of Object.entries(source || {})) {
      const ot = normalize(key);
      if (!ot) continue;
      const previous = value || {};
      out[ot] = {
        ot: String(previous.ot || key).trim(),
        firstSeenAt: String(previous.firstSeenAt || ""),
        lastSeenAt: String(previous.lastSeenAt || ""),
        misses: Number(previous.misses) > 0 ? Number(previous.misses) : 1,
      };
    }
    return out;
  }

  function reconcileActiveWorkOrders(state, incomingWorkOrders, nowIso, options) {
    const source = state || {};
    const incoming = (incomingWorkOrders || []).map(normalizedLiteWorkOrder).filter((item) => normalize(item.ot));
    const active = new Set(incoming.map((item) => normalize(item.ot)));
    const currentByOt = new Map((source.workOrders || []).map((item) => [normalize(item?.ot), item]));
    const candidates = new Set([...(source.workOrders || []).map((item) => normalize(item?.ot)), ...(source.selectedOts || []).map(normalize)].filter(Boolean));
    const summaries = { ...(source.closedWorkOrderSummaries || {}) };
    const previousUnconfirmed = normalizeUnconfirmedMap(source.unconfirmedWorkOrders);

    // (1) Evidencia positiva: el payload dice que ya no existe, o el estatus dice cerrada.
    // Solo esto puede cerrar en una sola pasada. Se mira TANTO lo que viene como lo que ya
    // teniamos: si NetSuite devuelve una OT con estatus CERRADA, es evidencia aunque venga
    // listada, y si su ficha previa decia CERRADA, tampoco hay nada que revalidar.
    const explicitlyGone = new Set();
    for (const item of incoming) {
      const ot = normalize(item.ot);
      if (item.exists === false || hasExplicitClosedStatus(item.status)) explicitlyGone.add(ot);
    }
    for (const [ot, current] of currentByOt) {
      if (explicitlyGone.has(ot)) continue;
      if (hasExplicitClosedStatus(normalizedLiteWorkOrder(current).status)) explicitlyGone.add(ot);
    }

    // (2) Ausencia sin evidencia: a la lista de por confirmar, NO a la de cerradas.
    const missing = [...candidates].filter((ot) => !active.has(ot) && !explicitlyGone.has(ot));

    // (3) Guardia de caída masiva. Si esto se dispara, el payload vino incompleto y no se
    // marca ninguna OT: contaminar la lista de por confirmar sería tan malo como podar.
    const liveCount = candidates.size;
    const massDrop = missing.length > 0
      && liveCount >= UNCONFIRMED_MIN_RELEVANT
      && missing.length / liveCount > UNCONFIRMED_MASS_RATIO;

    const unconfirmed = { ...previousUnconfirmed };
    if (massDrop) {
      // Se limpia lo visto en ESTA pasada (vuelve a estar activa) y se deja el resto igual.
      for (const ot of active) delete unconfirmed[ot];
    } else {
      for (const ot of missing) {
        const previous = previousUnconfirmed[ot];
        unconfirmed[ot] = {
          ot: previous?.ot || String(currentByOt.get(ot)?.ot || ot).trim(),
          firstSeenAt: previous?.firstSeenAt || String(nowIso || ""),
          lastSeenAt: String(nowIso || ""),
          misses: (previous?.misses || 0) + 1,
        };
      }
      for (const ot of active) delete unconfirmed[ot];
    }

    // SOLO SE PODA CON EVIDENCIA POSITIVA. Antes, una OT que faltaba dos veces seguidas se
    // daba por cerrada. Eso NO era confirmacion: era la ausencia persistiendo, y el 2026-09-26
    // se cambio porque el usuarioovskia exactamente que no: la OT tiene que quedarse hasta que
    // NetSuite DIGA que esta cerrada. Por eso la segunda ausencia ya no poda: ahora la
    // confirma confirmWorkOrderClosures, que pregunta folio por folio al 2244 y lee el estatus
    // real. Ver confirmWorkOrderClosures en src/server/16-inspection-service.js.
    // SE VUELVE A PODER POR SEGUNDA AUSENCIA solo si el llamador lo pide explicitamente, que es
    // lo que hace applyNetSuiteClosingConfirmation del lado del cliente. Por omision, no.
    const confirmed = new Set();
    for (const ot of explicitlyGone) confirmed.add(ot);
    if (options && options.confirmedBySource instanceof Set) {
      for (const ot of options.confirmedBySource) {
        if (unconfirmed[normalize(ot)]) confirmed.add(normalize(ot));
      }
    }
    for (const ot of confirmed) delete unconfirmed[ot];

    const closed = new Set(confirmed);
    Object.keys(summaries).forEach((key) => {
      if (active.has(normalize(key))) delete summaries[key];
    });

    for (const ot of closed) {
      const current = currentByOt.get(ot) || { ot };
      const existingKey = Object.keys(summaries).find((key) => normalize(key) === ot);
      if (!existingKey) {
        const relatedOperations = (source.operations || []).filter((operation) => normalize(operation?.ot) === ot);
        summaries[String(current.ot || ot).trim()] = compactClosedWorkOrder(current, relatedOperations, nowIso);
      }
    }

    const keepOt = (ot) => !closed.has(normalize(ot));
    const compactRows = (rows) => (rows || []).filter((row) => keepOt(row?.ot)).map((row) => ({ ...row }));
    const currentOperations = (source.operations || []).filter((operation) => keepOt(operation?.ot)).map((operation) => ({ ...operation }));
    const operationPlanStatuses = Object.fromEntries(Object.entries(source.operationPlanStatuses || {})
      .filter(([, status]) => keepOt(status?.ot))
      .map(([key, status]) => [key, { ...status }]));
    const selectedOperation = (source.operations || []).find((operation) => String(operation?.id) === String(source.selectedOperationId || ""));
    const selectedOperationRemoved = Boolean(source.selectedOperationId) && !currentOperations
      .some((operation) => String(operation?.id) === String(source.selectedOperationId));
    const selectedOperationId = closed.has(normalize(selectedOperation?.ot)) || selectedOperationRemoved ? "" : source.selectedOperationId;
    // Lo que vino en el payload entra, EXCEPTO lo que tiene evidencia de cierre. Y lo que
    // sigue vivo pero no vino, SE CONSERVA con su ficha anterior: antes se descartaba sin
    // dejar rastro, y esa ficha es lo unico que prueba que la OT existia.
    const nextWorkOrders = [
      ...incoming
        .filter((item) => !explicitlyGone.has(normalize(item.ot)))
        .map((item) => ({ ...mergeLiteWorkOrder(currentByOt.get(normalize(item.ot)), item) })),
      ...[...candidates]
        .filter((ot) => !active.has(ot) && !closed.has(ot) && currentByOt.has(ot))
        .map((ot) => ({ ...currentByOt.get(ot) })),
    ];
    return {
      ...source,
      selectedOts: (source.selectedOts || []).filter(keepOt),
      lockedOts: (source.lockedOts || []).filter(keepOt),
      expandedOts: (source.expandedOts || []).filter(keepOt),
      workOrders: nextWorkOrders,
      operations: currentOperations,
      operationPlanStatuses,
      publishedPlanStatuses: compactPublishedPlanStatuses(source, keepOt),
      materials: compactRows(source.materials),
      otConfigurations: withoutOtKeyedValues(source.otConfigurations, closed),
      planningConfigByOt: withoutOtKeyedValues(source.planningConfigByOt, closed),
      preparedPlanningByOt: withoutOtKeyedValues(source.preparedPlanningByOt, closed),
      lastSchedule: source.lastSchedule ? {
        ...source.lastSchedule,
        scheduledOts: (source.lastSchedule.scheduledOts || []).filter(keepOt),
      } : source.lastSchedule,
      selectedDetailOt: closed.has(normalize(source.selectedDetailOt)) ? "" : source.selectedDetailOt,
      selectedOperationId,
      closedWorkOrderSummaries: summaries,
      unconfirmedWorkOrders: unconfirmed,
      lastWorkOrderReconcile: {
        at: String(nowIso || ""),
        incoming: incoming.length,
        live: liveCount,
        missing: missing.length,
        confirmedClosed: closed.size,
        massDrop: Boolean(massDrop),
        unconfirmedOts: Object.keys(unconfirmed),
      },
    };
  }

  function removeClosedWorkOrdersFromDraft(state, closedOts, nowIso) {
    const source = state || {};
    const closed = new Set((Array.isArray(closedOts) ? closedOts : []).map(normalize).filter(Boolean));
    if (!closed.size) return { ...(source || {}) };
    const keep = (items) => (items || []).filter((item) => !closed.has(normalize(item)));
    const keepRow = (row) => !closed.has(normalize(row?.ot));
    const summaries = { ...(source.closedWorkOrderSummaries || {}) };
    const workOrderByOt = new Map((source.workOrders || []).map((item) => [normalize(item?.ot), item]));
    for (const ot of closed) {
      const current = workOrderByOt.get(ot) || { ot };
      const existingKey = Object.keys(summaries).find((key) => normalize(key) === ot);
      if (!existingKey) {
        // MEDIDO 2026-11-01 (OT 3300): una OT cerrada sin ficha (no esta en `source.workOrders`)
        // y sin operaciones quedaba como `{ ot }` y `compactClosedWorkOrder` guardaba un resumen
        // sin articulo ni cantidad (item:'' , quantity:0), que despues el reporte inyectaba como
        // fila fantasma. Ese resumen no describe ningun ensamble real: no se debe persistir.
        const relatedOperations = (source.operations || []).filter((operation) => normalize(operation?.ot) === ot);
        const tieneArticulo = !!String(current.item || current.article || current.parte || "").trim();
        const tieneCantidad = (Number(current.quantity) || Number(current.cantidad) || 0) >= 1;
        if (tieneArticulo || tieneCantidad || relatedOperations.length) {
          summaries[String(current.ot || ot).trim()] = compactClosedWorkOrder(current, relatedOperations, nowIso);
        }
      }
    }
    const operations = (source.operations || []).filter(keepRow).map((operation) => ({ ...operation }));
    const selectedOperationRemoved = Boolean(source.selectedOperationId) && !operations
      .some((operation) => String(operation?.id) === String(source.selectedOperationId));
    return {
      ...source,
      workOrders: (source.workOrders || []).filter(keepRow).map((item) => ({ ...item })),
      selectedOts: keep(source.selectedOts),
      lockedOts: keep(source.lockedOts),
      expandedOts: keep(source.expandedOts),
      operations,
      operationPlanStatuses: Object.fromEntries(Object.entries(source.operationPlanStatuses || {})
        .filter(([, status]) => !closed.has(normalize(status?.ot)))
        .map(([key, status]) => [key, { ...status }])),
      publishedPlanStatuses: compactPublishedPlanStatuses(source, (ot) => !closed.has(normalize(ot))),
      materials: (source.materials || []).filter(keepRow).map((item) => ({ ...item })),
      otConfigurations: withoutOtKeyedValues(source.otConfigurations, closed),
      planningConfigByOt: withoutOtKeyedValues(source.planningConfigByOt, closed),
      preparedPlanningByOt: withoutOtKeyedValues(source.preparedPlanningByOt, closed),
      lastSchedule: source.lastSchedule ? {
        ...source.lastSchedule,
        scheduledOts: keep(source.lastSchedule.scheduledOts),
      } : source.lastSchedule,
      selectedDetailOt: closed.has(normalize(source.selectedDetailOt)) ? "" : source.selectedDetailOt,
      selectedOperationId: selectedOperationRemoved ? "" : source.selectedOperationId,
      closedWorkOrderSummaries: summaries,
    };
  }

  function purgeClosedWorkOrderRetention(state, nowIso) {
    const source = state || {};
    const now = new Date(nowIso).getTime();
    const expired = new Set(Object.entries(source.closedWorkOrderSummaries || {})
      .filter(([, summary]) => Number.isFinite(now) && now - new Date(summary?.closedDetectedAt).getTime() >= 5 * 86400000)
      .map(([ot]) => normalize(ot)));
    const operations = (source.operations || []).filter((operation) => !expired.has(normalize(operation?.ot))).map((operation) => ({ ...operation }));
    const selectedOperationRemoved = Boolean(source.selectedOperationId) && !operations
      .some((operation) => String(operation?.id) === String(source.selectedOperationId));
    return {
      ...source,
      operations,
      operationPlanStatuses: Object.fromEntries(Object.entries(source.operationPlanStatuses || {})
        .filter(([, status]) => !expired.has(normalize(status?.ot)))
        .map(([key, status]) => [key, { ...status }])),
      publishedPlanStatuses: compactPublishedPlanStatuses(source, (ot) => !expired.has(normalize(ot))),
      selectedDetailOt: expired.has(normalize(source.selectedDetailOt)) ? "" : source.selectedDetailOt,
      selectedOperationId: selectedOperationRemoved ? "" : source.selectedOperationId,
      closedWorkOrderSummaries: { ...(source.closedWorkOrderSummaries || {}) },
    };
  }

  /**
   * LAS OTS QUE UN GUARDADO QUITARIA DE LA COLA SIN QUE NADIE LAS RETIRARA.
   *
   * POR QUE EXISTE. MEDIDO 2026-12-03 (OT 4563 y 85 mas). Un guardado a las 13:39:55 UTC envio
   * `selected_ots` con solo las 45 OTs del ultimo plan programado, mientras su payload todavia
   * llevaba las operaciones de las otras 83. `plan_guardar` deriva de ese diff las retiradas
   * (`v_salientes`, schema-supabase-plan.sql:783) y marco `retirada_en` en 795 operaciones de 83
   * OTs en el mismo instante; la cola quedo en 45 y esas OTs reaparecieron en Backlog al recargar.
   * Ninguna estaba cerrada en NetSuite, no habia marcas de "por confirmar" y `operation_events`
   * no registro nada: no fue una generacion, ni un cierre, ni un retiro de una persona. Fue un
   * estado reemplazado por una lista mas corta y guardado entero.
   *
   * LA REGLA QUE ESTE PREDICADO DEFIENDE (RULE-OT-058, que escribe lo que RULE-OT-053 ya exigia): la cola solo se
   * encoge por un retiro explicito de una persona o por evidencia de cierre. Ni un sync, ni una
   * importacion, ni una normalizacion pueden encogerla.
   *
   * Devuelve las OTs (normalizadas) que estan en `colaAnterior`, no estan en `colaNueva`, no
   * estan en `removidas` (los tombstones de retiro de esta pagina) y `cerrada` no confirma
   * cerrada. Vacio = el encogimiento esta autorizado.
   */
  function otsQueSePierdenSinPermiso(colaAnterior, colaNueva, opciones) {
    const antes = Array.isArray(colaAnterior) ? colaAnterior : [];
    const despues = new Set((Array.isArray(colaNueva) ? colaNueva : []).map(normalize).filter(Boolean));
    const removidas = new Set(((opciones && opciones.removidas) || []).map(normalize).filter(Boolean));
    const cerrada = opciones && typeof opciones.cerrada === "function" ? opciones.cerrada : null;
    const perdidas = [];
    antes.forEach((ot) => {
      const clave = normalize(ot);
      if (!clave || despues.has(clave) || removidas.has(clave)) return;
      if (cerrada && cerrada(ot) === true) return;
      if (perdidas.indexOf(clave) < 0) perdidas.push(clave);
    });
    return perdidas;
  }

  /**
   * RULE-OT-058 — DE LAS OTs QUE UN GUARDADO QUITARIA, CUALES SIGUEN SIN PERMISO DESPUES
   * DE PREGUNTAR A NETSUITE.
   *
   * POR QUE HACE FALTA. `otsQueSePierdenSinPermiso` solo autoriza un cierre si el estado
   * local todavia lo recuerda (`state.workOrders` o `state.closedWorkOrderSummaries`). Ese
   * recuerdo se pierde por dos caminos deliberados: la ficha cerrada no entra al catalogo
   * (`soloWorkOrdersAbiertas`) y el resumen de cierre se poda cuando no trae articulo ni
   * cantidad (para que el reporte no invente filas fantasma). MEDIDO 2026-12-04 (usuario,
   * alta de la OT 4622): 16 OTs ya cerradas en NetSuite habian desaparecido de la pantalla y
   * el guardado que las sacaria de `selected_ots` quedaba frenado para siempre, porque no
   * habia forma de probar el cierre desde el estado.
   *
   * LA RESPUESTA YA EXISTE: `confirmWorkOrderClosures` lee `work_orders`, que trae las
   * cerradas de los ultimos 90 dias (RULE-SUP-050) y usa `workOrderCerrada`. Aqui solo se
   * filtra: una OT cuya fila dice cerrada queda autorizada; found:false, estatus vacio o
   * abierto NO autoriza nada. Sin respuesta (fallo de red) se devuelven todas.
   */
  function otsSinCierreConfirmado(perdidas, resultados) {
    const confirmadas = new Set();
    for (const [clave, item] of Object.entries(resultados || {})) {
      if (item && item.closed === true) confirmadas.add(normalize(item.ot || clave));
    }
    return (Array.isArray(perdidas) ? perdidas : [])
      .map(normalize)
      .filter((ot) => ot && !confirmadas.has(ot));
  }

  function validarOrdenColaImportado(colaActual, bloqueadas, foliosDelArchivo) {
    // Importar el orden de la cola SOLO reordena: no agrega, no quita y no cambia datos.
    // La comparacion de folios es literal (trim + mayusculas): "OT-4563" no es "4563",
    // para no adivinar prefijos ni ceros que el archivo no trae.
    const claveOt = (valor) => String(valor == null ? "" : valor).trim().toUpperCase();
    // Se conserva el valor ORIGINAL de la cola (sin trim): el orden devuelto se asigna tal
    // cual a state.selectedOts. Solo la CLAVE se normaliza para comparar.
    const cola = (Array.isArray(colaActual) ? colaActual : [])
      .map((ot) => String(ot == null ? "" : ot))
      .filter((ot) => claveOt(ot));
    const bloqueadasSet = new Set((Array.isArray(bloqueadas) ? bloqueadas : []).map(claveOt).filter(Boolean));
    const porClave = new Map();
    cola.forEach((ot) => {
      const clave = claveOt(ot);
      if (clave && !porClave.has(clave)) porClave.set(clave, ot);
    });
    const entradas = (Array.isArray(foliosDelArchivo) ? foliosDelArchivo : [])
      .map((item, indice) => {
        if (item && typeof item === "object") {
          return { ot: String(item.ot == null ? "" : item.ot).trim(), fila: Number(item.fila) || indice + 2 };
        }
        return { ot: String(item == null ? "" : item).trim(), fila: indice + 2 };
      })
      .filter((item) => item.ot);
    const errores = [];
    const ignoradas = [];
    const vistas = new Map();
    const libresDelArchivo = [];
    entradas.forEach((entrada) => {
      const clave = claveOt(entrada.ot);
      if (vistas.has(clave)) {
        errores.push({ codigo: "DUPLICADA", ot: entrada.ot, fila: entrada.fila, repetidaEn: vistas.get(clave) });
        return;
      }
      vistas.set(clave, entrada.fila);
      if (!porClave.has(clave)) {
        errores.push({ codigo: "AJENA", ot: entrada.ot, fila: entrada.fila });
        return;
      }
      // Una OT que HOY tiene candado visible no deberia venir en el archivo (el export la
      // excluye). Si viene, se ignora: no se mueve y no se pierde.
      if (bloqueadasSet.has(clave)) {
        ignoradas.push({ ot: porClave.get(clave), fila: entrada.fila });
        return;
      }
      libresDelArchivo.push({ ot: porClave.get(clave), clave });
    });
    const libresEnCola = cola.filter((ot) => !bloqueadasSet.has(claveOt(ot)));
    const faltantes = [];
    const archivoClaves = new Set(libresDelArchivo.map((entrada) => entrada.clave));
    libresEnCola.forEach((ot) => {
      const clave = claveOt(ot);
      if (!archivoClaves.has(clave)) faltantes.push(ot);
    });
    if (!cola.length) errores.push({ codigo: "COLA_VACIA", ot: "", fila: 0 });
    if (!entradas.length) errores.push({ codigo: "SIN_OTS", ot: "", fila: 0 });
    // Una cola con folios repetidos no se puede reordenar sin perder uno: se rechaza.
    const vistasEnCola = new Set();
    cola.forEach((ot) => {
      const clave = claveOt(ot);
      if (vistasEnCola.has(clave)) errores.push({ codigo: "COLA_DUPLICADA", ot, fila: 0 });
      else vistasEnCola.add(clave);
    });
    if (faltantes.length) {
      faltantes.forEach((ot) => errores.push({ codigo: "FALTANTE", ot, fila: 0 }));
    }
    if (errores.length) {
      return { ok: false, errores, ignoradas, faltantes, orden: null, cambios: 0, total: cola.length };
    }
    const orden = cola.filter((ot) => bloqueadasSet.has(claveOt(ot)))
      .concat(libresDelArchivo.map((entrada) => entrada.ot));
    let cambios = 0;
    for (let indice = 0; indice < orden.length; indice += 1) {
      if (claveOt(orden[indice]) !== claveOt(cola[indice])) cambios += 1;
    }
    return { ok: true, errores, ignoradas, faltantes, orden, cambios, total: cola.length };
  }

  function needsPlanningPreparation(state, ot, signature) {
    if (!isOtEligibleForDraft(state, ot)) return false;
    return String(state?.preparedPlanningByOt?.[ot] || "") !== String(signature || "");
  }

  function canReusePlanningPreparation(state, ot, hasRequiredGaps) {
    if (hasRequiredGaps === true || !isOtEligibleForDraft(state, ot)) return false;
    return Boolean(String(state?.preparedPlanningByOt?.[ot] || "").trim());
  }

  function markPlanningPrepared(state, ot, signature) {
    return {
      ...(state || {}),
      preparedPlanningByOt: { ...(state?.preparedPlanningByOt || {}), [ot]: String(signature || "") },
    };
  }

  function commitPreparedOtSelection(state, ot, signature) {
    const selectedOts = [...(state?.selectedOts || [])];
    if (!selectedOts.some((item) => normalize(item) === normalize(ot))) selectedOts.push(String(ot));
    return markPlanningPrepared({ ...(state || {}), selectedOts }, String(ot), signature);
  }

  function planningPreparationSignature(input) {
    const value = input || {};
    return JSON.stringify({
      ot: normalize(value.ot),
      machine: normalize(value.machine),
      tool: normalize(value.tool),
      kit: normalize(value.kit),
      additionalTools: additionalToolList(value.additionalTools || value.additionalHerramentales).map((item) => {
        const entry = additionalToolEntry(item);
        return { herramental: normalize(entry.herramental), machine: normalize(entry.machine) };
      }),
      kitPending: value.kitPending === true,
      subcontractType: normalize(value.subcontractType),
      subcontractDays: Number(value.subcontractDays || 0),
      commercialType: normalize(value.commercialType),
      planningType: normalize(value.planningType),
      operationVersion: String(value.operationVersion || ""),
    });
  }

  function withoutEngineInternals(source) {
    return Object.fromEntries(Object.entries(source || {}).filter(([key]) => !String(key || "").startsWith("__")));
  }

  function buildDraftSnapshot(state, generatedAt) {
    const configurations = state?.otConfigurations || {};
    const configurationForOt = (ot) => {
      const key = Object.keys(configurations).find((item) => normalize(item) === normalize(ot));
      return key ? configurations[key] || {} : {};
    };
    return {
      ...withoutEngineInternals(state || {}),
      snapshotId: "draft",
      status: "BORRADOR",
      generatedAt: String(generatedAt || ""),
      planStart: state?.planStart || "",
      weekStart: mondayIso(state?.weekStart || state?.planStart || ""),
      selectedOts: [...(state?.selectedOts || [])],
      operations: draftExportOperations(state).map((operation) => {
        const next = { ...operation };
        if (["5459", "5527"].includes(String(next.ct || "").trim())) {
          const configuration = configurationForOt(next.ot);
          if (!String(next.maquina || "").trim()) next.maquina = String(configuration.machine || configuration.maquina || "").trim();
          if (!String(next.herramental || "").trim()) next.herramental = String(configuration.herramental || configuration.tool || "").trim();
          next.additionalHerramentales = additionalToolList(next.additionalHerramentales || configuration.additionalHerramentales || configuration.herramentalesExtra);
          if (!String(next.kitHerramental || "").trim() && next.kitPending !== true) next.kitHerramental = String(configuration.kitHerramental || configuration.kit || "").trim();
        }
        return next;
      }),
    };
  }

  function reconcilePublishedPlan(snapshot, currentState) {
    const published = snapshot?.fullState || snapshot || {};
    const current = currentState || {};
    const publishedOts = new Set((published.selectedOts || published.operations?.map((item) => item?.ot) || [])
      .map(normalize).filter(Boolean));
    const workOrders = new Map((current.workOrders || []).map((item) => [normalize(item?.ot), item]));
    const isOpen = (workOrder) => workOrder && workOrder.exists !== false &&
      !["CERRADA", "CERRADO", "CLOSED", "CANCELADA", "CANCELADO"].includes(normalize(workOrder.status || workOrder.estatus));
    const restored = new Set([...publishedOts].filter((ot) => isOpen(workOrders.get(ot))));
    const operationKey = (operation) => [normalize(operation?.ot), normalize(operation?.secuencia), normalize(operation?.ct)].join("|");
    const isGeneratedToolChange = (operation) => normalize(operation?.tipoInsercion) === "CAMBIO_HERRAMENTAL" &&
      Boolean(operation?.generatedBy || normalize(operation?.ct) === "TOOL_CHANGE");
    const publishedOperations = (published.operations || []).filter((operation) => restored.has(normalize(operation?.ot)) && !isGeneratedToolChange(operation));
    const publishedByKey = new Map(publishedOperations.map((operation) => [operationKey(operation), operation]));
    const currentRestored = (current.operations || []).filter((operation) => restored.has(normalize(operation?.ot)) && !isGeneratedToolChange(operation));
    let completedOperations = 0;
    let newOperations = 0;
    const reconciled = currentRestored.map((operation) => {
      const historical = publishedByKey.get(operationKey(operation));
      if (!historical) {
        newOperations += 1;
        return {
          ...operation, planStatus: "PENDIENTE", completedAt: undefined,
          fechaInicio: "", horaInicio: "", fechaFin: "", horaFin: "", locked: false,
        };
      }
      if (normalize(operation?.planStatus) === "COMPLETADA_PLAN") {
        completedOperations += 1;
        return { ...operation };
      }
      const next = { ...operation, ...historical, id: operation.id, ot: operation.ot, secuencia: operation.secuencia, ct: operation.ct };
      ["maquina", "machine", "herramental", "kitHerramental", "subcontractType", "subcontractDays"].forEach((field) => {
        if (operation[field] !== undefined && operation[field] !== null && operation[field] !== "") next[field] = operation[field];
      });
      next.planStatus = "PENDIENTE";
      delete next.completedAt;
      return next;
    });
    const untouched = (current.operations || []).filter((operation) => !restored.has(normalize(operation?.ot)));
    const publishedConfigurations = published.otConfigurations || {};
    const currentConfigurations = current.otConfigurations || {};
    const otConfigurations = { ...currentConfigurations };
    let preservedConfigurations = 0;
    restored.forEach((ot) => {
      const publishedKey = Object.keys(publishedConfigurations).find((key) => normalize(key) === ot);
      const currentKey = Object.keys(currentConfigurations).find((key) => normalize(key) === ot);
      const previous = publishedKey ? publishedConfigurations[publishedKey] || {} : {};
      const active = currentKey ? currentConfigurations[currentKey] || {} : {};
      if (Object.values(active).some((value) => value !== undefined && value !== null && value !== "")) preservedConfigurations += 1;
      const merged = { ...previous };
      Object.keys(active).forEach((field) => {
        if (active[field] !== undefined && active[field] !== null && active[field] !== "") merged[field] = active[field];
      });
      otConfigurations[currentKey || publishedKey || ot] = merged;
    });
    const currentKeys = new Set(currentRestored.map(operationKey));
    return {
      state: { ...current, selectedOts: [...restored], operations: [...reconciled, ...untouched], otConfigurations },
      summary: {
        restoredOts: restored.size,
        closedOts: publishedOts.size - restored.size,
        completedOperations,
        removedOperations: publishedOperations.filter((operation) => !currentKeys.has(operationKey(operation))).length,
        newOperations,
        preservedConfigurations,
      },
    };
  }

  function applyDraftToolSelection(operations, ot, tool, bendingCts, additionalTools = []) {
    const targetOt = normalize(ot);
    const allowed = new Set((bendingCts || []).map((ct) => normalize(ct)));
    const extras = additionalToolList(additionalTools);
    return (operations || []).map((operation) =>
      normalize(operation?.ot) === targetOt && allowed.has(normalize(operation?.ct))
        && operation?.generatedAdditionalTool !== true
        ? { ...operation, herramental: String(tool || "").trim(), additionalHerramentales: extras }
        : { ...operation });
  }

  function effectiveJobTool(state, job, bendingCts) {
    const cts = new Set((bendingCts || ["5459", "5527"]).map((value) => String(value || "").trim()));
    const operations = (job?.ops || []).filter((operation) => cts.has(String(operation?.ct || "").trim()));
    const configurations = state?.otConfigurations || {};
    const configurationKey = Object.keys(configurations).find((key) => normalize(configurations[key]?.ot || key) === normalize(job?.ot));
    const configured = configurationKey ? configurations[configurationKey] || {} : {};
    const configuredTool = String(configured.herramental || configured.tool || "").trim();
    const configuredTools = [configuredTool, ...additionalToolList(configured.additionalHerramentales || configured.herramentalesExtra).map((item) => additionalToolEntry(item).herramental)].filter(Boolean);
    if (configuredTools.length) return configuredTools.join(" + ");
    if (!operations.length) return "";
    const operationTool = operations.map((operation) => String(operation?.herramental || "").trim()).find(Boolean);
    const operationExtras = additionalToolList(operations.find((operation) => Array.isArray(operation?.additionalHerramentales) && operation.additionalHerramentales.length)?.additionalHerramentales).map((item) => additionalToolEntry(item).herramental);
    if (operationTool || operationExtras.length) return [operationTool, ...operationExtras].filter(Boolean).join(" + ");
    const article = normalize(job?.parte);
    const catalog = (state?.toolCatalog || []).find((item) => item?.active !== false && normalize(item?.part || item?.parte) === article);
    return String(catalog?.herramental || "").trim();
  }

  function isCoherentDraft(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.operations) || !Array.isArray(snapshot.workOrders) || !Array.isArray(snapshot.selectedOts)) return false;
    const operationOts = new Set(snapshot.operations.map((item) => normalize(item?.ot)).filter(Boolean));
    const workOrderOts = new Set(snapshot.workOrders.map((item) => normalize(item?.ot)).filter(Boolean));
    return snapshot.selectedOts.every((ot) => operationOts.has(normalize(ot)) && workOrderOts.has(normalize(ot)));
  }

  function selectNewestCoherentDraft(localDraft, remoteDraft) {
    const candidates = [localDraft, remoteDraft].filter(isCoherentDraft);
    return candidates.sort((left, right) => {
      const freshness = (draft) => {
        const value = draft?.lastSchedule?.generatedAt;
        const parsed = typeof value === "string" && value ? Date.parse(value) : NaN;
        return Number.isFinite(parsed) ? parsed : -Infinity;
      };
      const leftFreshness = freshness(left);
      const rightFreshness = freshness(right);
      if (leftFreshness !== rightFreshness) {
        if (rightFreshness === -Infinity) return -1;
        if (leftFreshness === -Infinity) return 1;
        return rightFreshness - leftFreshness;
      }
      const revisionDiff = Number(right?.revision || 0) - Number(left?.revision || 0);
      if (revisionDiff !== 0) return revisionDiff;
      return String(right?.savedAt || "").localeCompare(String(left?.savedAt || ""));
    })[0] || null;
  }

  function selectAuthoritativeRemoteDraft(localDraft, remoteDraft) {
    return isCoherentDraft(remoteDraft) ? remoteDraft : (isCoherentDraft(localDraft) ? localDraft : null);
  }

  function defaultDailyPlanSource(snapshots, draft) {
    const published = (snapshots || []).filter(isPublishedPlanSnapshot)
      .sort((left, right) => String(right?.publishedAt || right?.generatedAt || "").localeCompare(String(left?.publishedAt || left?.generatedAt || "")));
    return published.length
      ? { type: "published", snapshotId: String(published[0].snapshotId || published[0].id || "") }
      : { type: "draft", snapshotId: "draft" };
  }

  function netSuiteSyncOutcome(workOrdersResult, planningResult) {
    if (!workOrdersResult?.ok) return {
      status: "failed",
      message: `No se pudieron sincronizar las OTs: ${workOrdersResult?.error || "error desconocido"}`,
    };
    if (!planningResult?.ok) return {
      status: "partial",
      message: "OTs actualizadas; operaciones pendientes de sincronizar",
    };
    return { status: "complete", message: "OTs y operaciones actualizadas" };
  }

  function reportCategories(operation) {
    const type = normalize(operation?.tipoInsercion);
    const operator = normalize(operation?.operador);
    const categories = [];
    if (type === "SUBCONTRATO" || operator === "SUBCONTRATO") categories.push("subcontract");
    if (type === "CAMBIO_HERRAMENTAL" || operator === "AJUSTADOR") categories.push("adjuster");
    if (operator && operator !== "SUBCONTRATO" && operator !== "AJUSTADOR" && type !== "CAMBIO_HERRAMENTAL" && type !== "SUBCONTRATO") {
      categories.push("operator");
    }
    return categories;
  }

  function classifyReportOperation(operation) {
    const categories = reportCategories(operation);
    return categories.length === 1 ? categories[0] : null;
  }

  function reportCoverageIssues(operations) {
    return (operations || []).flatMap((operation) => {
      const categories = reportCategories(operation);
      if (categories.length === 1) return [];
      return [{
        id: operation?.id,
        ot: operation?.ot,
        secuencia: operation?.secuencia,
        descripcion: operation?.descripcion || operation?.tipoInsercion || "",
        categories,
        diagnostic: categories.length ? `Categoria ambigua: ${categories.join(", ")}` : "Operacion sin categoria de reporte",
      }];
    });
  }

  function reportCoverageDiagnostics(operations) {
    return reportCoverageIssues((operations || []).filter((operation) => {
      const completed = normalize(operation?.planStatus) === "COMPLETADA_PLAN";
      return !completed && Boolean(operation?.fechaInicio && operation?.fechaFin);
    })).map((issue) => ({
      ...issue,
      text: `OT ${issue.ot || "sin OT"} · Secuencia ${issue.secuencia ?? "sin secuencia"} · ${issue.descripcion || "sin descripcion"} · Categorias: ${issue.categories.length ? issue.categories.join(", ") : "ninguna"} · ${issue.diagnostic}`,
    }));
  }

  function isoDate(value) {
    const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return "";
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    return date.toISOString().slice(0, 10);
  }

  function reportDateRange(startDate, futureDays) {
    const start = isoDate(startDate);
    const days = Math.max(1, Math.min(5, Number(futureDays) || 1));
    const endDate = new Date(`${start}T00:00:00Z`);
    endDate.setUTCDate(endDate.getUTCDate() + days);
    return { start, end: endDate.toISOString().slice(0, 10), futureDays: days };
  }

  function selectReportRows(rows, options = {}) {
    const range = reportDateRange(options.startDate, options.futureDays);
    const statusRows = filterOperationsByPlanStatus(rows, options.status || "PENDIENTES");
    const selected = statusRows.filter((row) => {
      const date = isoDate(row?.fechaInicio || row?.startDate || row?.date);
      return Boolean(date) && date <= range.end;
    }).sort((left, right) => {
      const a = `${left?.fechaInicio || left?.startDate || left?.date || ""}T${left?.horaInicio || left?.startTime || "00:00"}`;
      const b = `${right?.fechaInicio || right?.startDate || right?.date || ""}T${right?.horaInicio || right?.startTime || "00:00"}`;
      return a.localeCompare(b) || String(left?.id || "").localeCompare(String(right?.id || ""));
    });
    const limit = Math.max(1, Number(options.limit) || 25);
    return { rows: selected.slice(0, limit), total: selected.length, range };
  }

  function isUnsupportedDraftSnapshotError(error) {
    return /metodo no permitido:\s*saveDraftSnapshot/i.test(String(error?.message || error || ""));
  }

  function weeklyPlanningTypeClass(value) {
    const type = normalize(value);
    if (type === "PROTOTIPO") return "weekly-row--prototype";
    if (type === "EXPEDITADO") return "weekly-row--expedited";
    return "";
  }

  function finiteNonNegative(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : 0;
  }

  function hasFinishingValue(value) {
    return value !== null && value !== undefined && String(value).trim() !== "";
  }

  function finiteResult(value) {
    return Number.isFinite(value) ? value : 0;
  }

  function uniqueFinishingRows(rows) {
    const seen = new Set();
    return (rows || []).filter((row, index) => {
      const normalizedOt = normalize(row?.ot);
      const key = normalizedOt || `__ROW_${index}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function effectiveFinishingAmount(row) {
    const pendingPieces = finiteNonNegative(row?.pendingPieces);
    if (hasFinishingValue(row?.amount)) return finiteNonNegative(row.amount);
    return hasFinishingValue(row?.unitPrice) ? finiteResult(finiteNonNegative(row.unitPrice) * pendingPieces) : 0;
  }

  function weeklyFinishingCost(rows) {
    let finishingPieces = 0;
    let totalCost = 0;
    uniqueFinishingRows(rows).forEach((row) => {
      const pendingPieces = finiteNonNegative(row?.pendingPieces);
      finishingPieces = finiteResult(finishingPieces + pendingPieces);
      totalCost = finiteResult(totalCost + effectiveFinishingAmount(row));
    });
    const costPerPiece = finishingPieces ? finiteResult(totalCost / finishingPieces) : 0;
    return { finishingPieces, totalCost, costPerPiece };
  }

  function weeklyFinishingRowsByType(rows) {
    const grouped = new Map();
    for (const row of uniqueFinishingRows(rows)) {
      const type = normalize(row?.jobType) || "SIN TIPO";
      const current = grouped.get(type) || [];
      current.push(row);
      grouped.set(type, current);
    }
    return [...grouped.entries()]
      .map(([type, typeRows]) => {
        const cost = weeklyFinishingCost(typeRows);
        return { type, pieces: cost.finishingPieces, amount: cost.totalCost, costPerPiece: cost.costPerPiece };
      })
      .sort((a, b) => b.amount - a.amount || a.type.localeCompare(b.type, "es"));
  }

  function mondayIso(value) {
    const iso = isoDate(String(value || "").slice(0, 10));
    if (!iso) return "";
    const date = new Date(`${iso}T00:00:00Z`);
    const day = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() - day + 1);
    return date.toISOString().slice(0, 10);
  }

  function selectIncrementalBase(snapshots, weekStart, draft) {
    const week = mondayIso(weekStart);
    const published = (snapshots || []).filter((snapshot) => {
      const status = normalize(snapshot?.status || snapshot?.planStatus);
      return mondayIso(snapshot?.weekStart || snapshot?.planStart) === week &&
        (Boolean(snapshot?.publishedAt) || status === "PUBLICADO");
    }).sort((a, b) => String(b?.publishedAt || b?.generatedAt || "").localeCompare(String(a?.publishedAt || a?.generatedAt || "")));
    return published[0] || draft || null;
  }

  function incrementalOtSignature(source, ot) {
    source = source?.fullState || source || {};
    const key = normalize(ot);
    const workOrder = (source?.workOrders || []).find((item) => normalize(item?.id || item?.ot || item?.tranid) === key) || {};
    const configKey = Object.keys(source?.otConfigurations || {}).find((item) => normalize(item) === key);
    const config = configKey ? source.otConfigurations[configKey] || {} : {};
    const operationStates = (source.operations || []).filter((operation) => normalize(operation?.ot) === key)
      .map((operation) => `${Number(operation?.secuencia || 0)}:${normalize(operation?.ct)}:${normalize(operation?.planStatus || operation?.operationState)}`)
      .sort();
    return JSON.stringify({
      quantity: workOrder.pendingQuantity ?? workOrder.quantity ?? workOrder.cantidad ?? "",
      priority: config.priority ?? workOrder.priority ?? "",
      dueDate: config.dueDate ?? workOrder.dueDate ?? workOrder.fechaEntrega ?? "",
      machine: config.machine ?? config.maquina ?? "",
      tool: config.tool ?? config.herramental ?? "",
      kit: config.kit ?? config.kitHerramental ?? "",
      subcontractType: config.subcontractType ?? "",
      subcontractDays: config.subcontractDays ?? "",
      operationStates,
    });
  }

  function operationsStartingInWeek(source, weekStart) {
    source = source?.fullState || source || {};
    const week = mondayIso(weekStart);
    if (!week) return 0;
    const operations = Array.isArray(source) ? source : (source.operations || []);
    return operations.reduce((count, operation) => {
      const start = isoDate(String(operation?.fechaInicio || operation?.startDate || "").slice(0, 10));
      return start && mondayIso(start) === week ? count + 1 : count;
    }, 0);
  }

  function preservedOperationAcrossReschedule(operation) {
    const status = normalize(String(operation?.planStatus || operation?.estatus || operation?.operationState || ""));
    const historical = operation?.historical === true || operation?.isHistorical === true ||
      status.includes("HISTORIC") || status.includes("PUBLICAD") || status.includes("GUARDAD");
    const completed = status.includes("COMPLETAD") || status.includes("EXCLUID");
    const frozen = operation?.locked === true || operation?.autoFrozen === true ||
      operation?.frozen === true || operation?.blocked === true;
    return historical || completed || frozen;
  }

  function planAnchoredAt(source, planStart) {
    source = source?.fullState || source || {};
    const week = mondayIso(planStart);
    if (!week) return false;
    const operations = Array.isArray(source) ? source : (source.operations || []);
    let inWeek = 0;
    let beforeWeek = 0;
    for (const operation of operations) {
      const start = isoDate(String(operation?.fechaInicio || operation?.startDate || "").slice(0, 10));
      if (!start) continue;
      const operationWeek = mondayIso(start);
      if (operationWeek === week) {
        inWeek += 1;
      } else if (operationWeek < week && !preservedOperationAcrossReschedule(operation)) {
        beforeWeek += 1;
      }
    }
    return inWeek > 0 && beforeWeek === 0;
  }

  function incrementalScope({ base = {}, current = {}, weekStart = "" } = {}) {
    base = base?.fullState || base || {};
    current = current?.fullState || current || {};
    const baseOts = new Map((base.selectedOts || []).map((ot) => [normalize(ot), String(ot)]).filter(([key]) => key));
    const currentOts = new Map((current.selectedOts || []).map((ot) => [normalize(ot), String(ot)]).filter(([key]) => key));
    const addedOts = [...currentOts].filter(([key]) => !baseOts.has(key)).map(([, ot]) => ot);
    const removedOts = [...baseOts].filter(([key]) => !currentOts.has(key)).map(([, ot]) => ot);
    const changedOts = [...currentOts].filter(([key, ot]) => baseOts.has(key) &&
      incrementalOtSignature(base, baseOts.get(key)) !== incrementalOtSignature(current, ot)).map(([, ot]) => ot);
    const sorter = (a, b) => String(a).localeCompare(String(b), "es", { numeric: true });
    const affectedOts = [...new Set([...removedOts, ...changedOts, ...addedOts])].sort(sorter);
    return {
      weekStart: mondayIso(weekStart),
      addedOts: addedOts.sort(sorter),
      changedOts: changedOts.sort(sorter),
      removedOts: removedOts.sort(sorter),
      affectedOts,
    };
  }

  function nextWeeklyVersion(snapshots, weekStart) {
    const week = mondayIso(weekStart);
    return (snapshots || []).filter((snapshot) => mondayIso(snapshot?.weekStart || snapshot?.planStart) === week)
      .reduce((max, snapshot) => Math.max(max, Number(snapshot?.version) || 0), 0) + 1;
  }

  function weeklyPlanIdentifier(weekStart, version) {
    const iso = mondayIso(weekStart);
    if (!iso) return "sin inicio";
    const [year, month, day] = iso.split("-");
    const label = `${day}/${month}/${year}`;
    const repeated = Math.max(0, Number(version || 1) - 1);
    return repeated > 0 ? `${label} version ${repeated}` : label;
  }

  function versionOtData(source, ot) {
    source = source?.fullState || source || {};
    const key = normalize(ot);
    const workOrder = (source.workOrders || []).find((item) => normalize(item?.ot || item?.id || item?.tranid) === key) || {};
    const configKey = Object.keys(source.otConfigurations || {}).find((item) => normalize(item) === key);
    const config = configKey ? source.otConfigurations[configKey] || {} : {};
    return {
      cantidad: workOrder.pendingQuantity ?? workOrder.quantity ?? workOrder.cantidad ?? "",
      prioridad: config.priority ?? workOrder.priority ?? "",
      entrega: config.dueDate ?? workOrder.dueDate ?? workOrder.fechaEntrega ?? "",
      maquina: config.machine ?? config.maquina ?? "",
      herramental: config.tool ?? config.herramental ?? "",
      kit: config.kit ?? config.kitHerramental ?? "",
      subcontrato: config.subcontractType ?? config.tipoSubcontrato ?? "",
      diasSubcontrato: config.subcontractDays ?? config.diasSubcontrato ?? "",
    };
  }

  function compactVersionDiff(previous, next) {
    previous = previous?.fullState || previous || {};
    next = next?.fullState || next || {};
    const previousOts = new Map((previous.selectedOts || []).map((ot) => [normalize(ot), String(ot)]).filter(([key]) => key));
    const nextOts = new Map((next.selectedOts || []).map((ot) => [normalize(ot), String(ot)]).filter(([key]) => key));
    const sorter = (a, b) => String(a).localeCompare(String(b), "es", { numeric: true });
    const addedOts = [...nextOts].filter(([key]) => !previousOts.has(key)).map(([, ot]) => ot).sort(sorter);
    const removedOts = [...previousOts].filter(([key]) => !nextOts.has(key)).map(([, ot]) => ot).sort(sorter);
    const changedOts = [...nextOts].filter(([key]) => previousOts.has(key)).map(([key, ot]) => {
      const before = versionOtData(previous, previousOts.get(key));
      const after = versionOtData(next, ot);
      const fields = Object.keys(after).filter((field) => String(before[field] ?? "") !== String(after[field] ?? ""));
      return fields.length ? { ot, fields } : null;
    }).filter(Boolean).sort((a, b) => sorter(a.ot, b.ot));
    return { addedOts, removedOts, changedOts };
  }

  function loadOperationsForMode(snapshot, statusOverlay, mode) {
    const source = snapshot?.fullState || snapshot || {};
    const operations = (source.operations || []).map((operation) => ({ ...operation }));
    if (mode === "original") return operations;
    const operationKey = (operation) => [operation?.ot, operation?.secuencia, operation?.ct].map(normalize).join("|");
    const overlay = new Map((Array.isArray(statusOverlay) ? statusOverlay : [])
      .map((operation) => [operationKey(operation), operation]));
    const isCompleted = (operation) => normalize(overlay.get(operationKey(operation))?.planStatus || operation?.planStatus) === "COMPLETADA_PLAN";
    return operations.filter((operation) => mode === "completed" ? isCompleted(operation) : !isCompleted(operation));
  }

  return { withTimeout, hasPlanningData, planningOtSyncedAt, planningOtsWithData, planningDataAvailability, markPlanningOtSynced,
    workOrderSyncAgeMs, needsWorkOrderSyncBeforeSchedule,
    prepareDraftForReschedule, filterOperationsByPlanStatus,
    normalizeGanttView, isActiveGanttView, isMachineGanttOperation, machinePlanRows, isOtEligibleForDraft, canRemoveSelectedOt, hasCompletedPlanOperations: (state, ot) => otHasCompletedOperation_(state, normalize(ot)), ganttOperationTiming,
    ganttPlanWindow, ganttDayIndex, ganttCumulativeWorkBefore, ganttTotalWidth,
    isOtLockedInState, otHasCompletedOperations, pendingOperationsForOt, operationsRouteSignature,
    classifySmartSyncChange, finalizeSmartSyncSummary, smartSyncSummaryMessage,
    mergeOtRouteOperation, mergeOtRouteOperations,
    compareWorkOrderLite, applyConfirmedWorkOrderChanges, schedulingSelectedOts, removeOtFromDraft,
    setDraftOperationCompletion, isPendingDraftOperation, isPublishedPlanSnapshot, operationalPlanOptions, draftExportOperations,
    draftScheduledOperations, reconcileOperationPlanStatuses, pruneDraftToOpenWorkOrders, reconcileActiveWorkOrders, removeClosedWorkOrdersFromDraft, purgeClosedWorkOrderRetention,
    otsQueSePierdenSinPermiso, otsSinCierreConfirmado, validarOrdenColaImportado,
    needsPlanningPreparation, canReusePlanningPreparation, markPlanningPrepared, commitPreparedOtSelection, planningPreparationSignature,
    buildDraftSnapshot, reconcilePublishedPlan, applyDraftToolSelection, effectiveJobTool,
    isCoherentDraft, selectNewestCoherentDraft, selectAuthoritativeRemoteDraft, defaultDailyPlanSource,
    netSuiteSyncOutcome,
    classifyReportOperation, reportCoverageIssues, reportCoverageDiagnostics, reportDateRange, selectReportRows,
    isUnsupportedDraftSnapshotError, weeklyPlanningTypeClass, effectiveFinishingAmount,
    weeklyFinishingCost, weeklyFinishingRowsByType,
    mondayIso, operationsStartingInWeek, planAnchoredAt, selectIncrementalBase, incrementalScope, nextWeeklyVersion, weeklyPlanIdentifier, compactVersionDiff, loadOperationsForMode,
    operationPlanStatusEntry };
});
