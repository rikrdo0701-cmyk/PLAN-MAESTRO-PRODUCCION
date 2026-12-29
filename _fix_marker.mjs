import { readFileSync, writeFileSync } from "node:fs";
const app = readFileSync("src/web/planning/app.js", "utf8").replace(/\r/g, "");
const fa = app.indexOf("async function loadAppStateInBackground");
const fb = app.indexOf("async function maybeRestoreSavedDraftOnBoot", fa);
if (fa === -1 || fb === -1) { process.exit(1); }
const func = app.substring(fa, fb).trim();
const build = readFileSync("scripts/build-appscript.mjs", "utf8");
const sm = build.indexOf("startupMarker =");
const sr = build.indexOf("startupReplacement =", sm);
const se = build.indexOf("async function planningStateHasDemoOnly", sr);
if (sm === -1 || sr === -1 || se === -1) process.exit(1);
const lines = func.split("\n");
const markerStr = lines.join("\n");
const replaceLines = lines.map(function(l) {
  const t = l.trim();
  if (t.startsWith("const snapshotsRequest = loadPlanSnapshots(")) {
    return l.replace("loadPlanSnapshots(false", "loadPlanSnapshots(true");
  }
  if (t === "purgeClosedWorkOrderRetention();") {
    return "  await snapshotsRequest;\n  const restoredDraft = loaded ? await restoreDraftPlanFromSharedState() : false;\n" + l;
  }
  if (t.startsWith("if (typeof cargarFaltanteSemanal")) {
    return '  if (restoredDraft) showToast("Se cargo el plan guardado desde Google Sheets");\n' + l;
  }
  return l;
}).join("\n");
const before = build.substring(0, sm);
const afterSM = build.indexOf("`;", sm) + 2;
const between = build.substring(afterSM, sr);
const afterSR = build.indexOf("`;", sr) + 2;
const rest = build.substring(afterSR);
const newBuild = before + "const startupMarker = `" + markerStr + "`;" + between + "const startupReplacement = `" + replaceLines + "`;" + rest;
writeFileSync("scripts/build-appscript.mjs", newBuild, "utf8");
console.log("marker updated");