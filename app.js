import { normalizeVin, isValidVinFormat, checkDigitMatches, extractVin, extractVinCandidates } from "./vin.js";
import { sound } from "./sound.js";

const DECODE_URL = (vin) =>
  `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${vin}?format=json`;
const RECALLS_URL = (make, model, year) =>
  `https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}&modelYear=${encodeURIComponent(year)}`;
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
const COLLECTION_KEY = "waink.collection";
const MAX_COLLECTION = 200;
const HOLD_TIMEOUT_MS = 12000;

// Rough price estimate. NHTSA has no prices and no free key-less price source is
// used, so this is a guide: the make's price tier, then a depreciation curve by age.
// Mileage and condition aren't known.
const TIER_NEW_PRICE = { budget: 20000, mainstream: 30000, luxury: 80000, exotic: 180000 };
const MAKE_TIER = {
  budget: ["KIA", "HYUNDAI", "SUZUKI", "MITSUBISHI", "SCION", "GEO", "SATURN", "DAEWOO"],
  luxury: ["ACURA", "ALFA ROMEO", "AUDI", "BMW", "CADILLAC", "GENESIS", "INFINITI", "JAGUAR",
    "LAND ROVER", "LEXUS", "LINCOLN", "MERCEDES-BENZ", "MINI", "PORSCHE", "TESLA", "VOLVO"],
  exotic: ["ASTON MARTIN", "BENTLEY", "BUGATTI", "FERRARI", "LAMBORGHINI", "LOTUS", "MASERATI",
    "MCLAREN", "ROLLS-ROYCE"],
};
const RETAINED_PER_YEAR = 0.88; // each year keeps 88% of the last
const RETAINED_FLOOR = 0.12;    // older cars settle at 12% of new

const $ = (id) => document.getElementById(id);
const cam = $("cam");
const camMsg = $("cam-msg");
const scanBtn = $("scan");
const statusEl = $("status");
const vinInput = $("vin");
const viewfinder = document.querySelector(".viewfinder");
const list = $("list");
const emptyEl = $("empty");
const totalEl = $("total");
const countEl = $("count");
const muteBtn = $("mute");
const sheet = $("sheet");
const sheetYear = $("sheet-year");
const sheetName = $("sheet-name");
const sheetPrice = $("sheet-price");
const sheetBody = $("sheet-body");
const sheetAction = $("sheet-action");
const vinDialog = $("vin-dialog");
const frameCanvas = document.createElement("canvas");
const tabs = document.querySelectorAll(".tab");
const sheetTabs = document.querySelectorAll(".seg button");

let holdToken = null;      // set while the scan button is held
let holdSweep = null;      // sound handle for the rising hold tone
let ocrWorkerPromise = null;
let current = null;        // vehicle open in the sheet
let sheetTab = "details";

const money = (n) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);

function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle("error", isError);
}

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  Object.assign(node, attrs);
  if (text !== undefined) node.textContent = text;
  return node;
}

function valueOrDash(v) {
  const s = (v ?? "").toString().trim();
  return s && s !== "0" && s.toLowerCase() !== "not applicable" ? s : "Not listed";
}

const KEEP_CASE = new Set(["BMW", "GMC", "MG", "CR-V", "RAV4", "MINI"]);
const titleCase = (s) => String(s || "").toLowerCase().replace(/[a-z]+/g, (w) => {
  const up = w.toUpperCase();
  return KEEP_CASE.has(up) ? up : w[0].toUpperCase() + w.slice(1);
});

function carName(info) {
  return [info.Make, info.Model].filter(Boolean).map(titleCase).join(" ") || "Car";
}

function estimatePrice(info) {
  const year = Number(info.ModelYear);
  if (!year) return null;
  const make = (info.Make || "").toUpperCase();
  const tier = Object.keys(MAKE_TIER).find((t) => MAKE_TIER[t].includes(make)) || "mainstream";
  const age = Math.max(0, new Date().getFullYear() - year);
  const retained = Math.max(RETAINED_FLOOR, RETAINED_PER_YEAR ** age);
  return Math.max(500, Math.round((TIER_NEW_PRICE[tier] * retained) / 100) * 100);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Data ----------

async function decodeVin(vin) {
  const res = await fetch(DECODE_URL(vin));
  if (!res.ok) throw new Error(`decoder returned ${res.status}`);
  const data = await res.json();
  const r = data.Results?.[0];
  if (!r) throw new Error("no data returned for this VIN");
  return r;
}

async function fetchRecalls(make, model, year) {
  if (!make || !model || !year) return [];
  const res = await fetch(RECALLS_URL(make, model, year));
  if (!res.ok) throw new Error(`recall lookup returned ${res.status}`);
  const data = await res.json();
  return data.results || [];
}

function buildVehicle(vin, info) {
  const warnings = [];
  if (info.ErrorCode && info.ErrorCode !== "0") {
    warnings.push(`The decoder flagged a problem: ${info.ErrorText || "check the VIN"}.`);
  }
  if (isValidVinFormat(vin) && !checkDigitMatches(vin)) {
    warnings.push("The check digit doesn't match. Re-check the VIN, or this may be a non-North-American car.");
  }
  return { vin, info, warnings, recalls: null, recallError: null, recallLoading: false };
}

// ---------- Collection ----------

function loadCollection() {
  try {
    const parsed = JSON.parse(localStorage.getItem(COLLECTION_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

let collection = loadCollection();

function saveCollection() {
  try {
    localStorage.setItem(COLLECTION_KEY, JSON.stringify(collection));
  } catch {
    // Storage full or blocked: the collection still works for this visit.
  }
}

const inCollection = (vin) => collection.some((e) => e.vin === vin);

function renderCollection() {
  list.replaceChildren();
  let total = 0;
  for (const entry of collection) {
    const price = estimatePrice(entry.info);
    if (price) total += price;
    const btn = el("button", { type: "button", className: "item" });
    const text = el("span", { className: "item-text" });
    text.append(el("span", { className: "item-title" }, carName(entry.info)));
    text.append(el("span", { className: "item-sub" }, entry.info.ModelYear || ""));
    btn.append(text, el("span", { className: "item-price" }, price == null ? "—" : money(price)));
    btn.addEventListener("click", () => openVehicle(buildVehicle(entry.vin, entry.info)));
    const li = el("li");
    li.append(btn);
    list.append(li);
  }
  totalEl.textContent = money(total);
  countEl.textContent = collection.length === 1 ? "1 car" : `${collection.length} cars`;
  emptyEl.hidden = collection.length > 0;
}

function renderSheetAction() {
  const saved = current && inCollection(current.vin);
  sheetAction.textContent = saved ? "Remove from collection" : "Add to collection";
  sheetAction.className = saved ? "btn ghost" : "btn primary";
}

sheetAction.addEventListener("click", () => {
  if (!current) return;
  if (inCollection(current.vin)) {
    collection = collection.filter((e) => e.vin !== current.vin);
  } else {
    collection = [{ vin: current.vin, info: current.info, at: Date.now() }, ...collection]
      .slice(0, MAX_COLLECTION);
    sound.success();
  }
  saveCollection();
  renderCollection();
  renderSheetAction();
});

// ---------- Views and tabs ----------

function showView(name) {
  for (const v of document.querySelectorAll(".view")) {
    v.classList.toggle("active", v.id === `view-${name}`);
  }
  for (const t of tabs) {
    const on = t.dataset.view === name;
    if (on) t.setAttribute("aria-current", "page");
    else t.removeAttribute("aria-current");
  }
}

for (const t of tabs) t.addEventListener("click", () => showView(t.dataset.view));

// ---------- Car sheet ----------

function openVehicle(vehicle) {
  current = vehicle;
  setSheetTab("details");
  sheetYear.textContent = vehicle.info.ModelYear || "";
  sheetName.textContent = carName(vehicle.info);
  const price = estimatePrice(vehicle.info);
  sheetPrice.textContent = price == null ? "Unknown" : money(price);
  renderSheetAction();
  if (!sheet.open) sheet.showModal();
}

sheet.addEventListener("close", () => { current = null; });
$("sheet-close").addEventListener("click", () => sheet.close());

function setSheetTab(name) {
  sheetTab = name;
  for (const b of sheetTabs) b.setAttribute("aria-selected", String(b.dataset.tab === name));
  renderSheetBody();
}

for (const b of sheetTabs) b.addEventListener("click", () => setSheetTab(b.dataset.tab));

function renderSheetBody() {
  if (!current) return;
  sheetBody.replaceChildren();
  if (sheetTab === "details") renderSpecs(current);
  else renderRecalls(current);
}

function renderSpecs({ vin, info, warnings }) {
  for (const w of warnings) sheetBody.append(el("p", { className: "warn" }, w));
  const specs = [
    ...(isValidVinFormat(vin) ? [["VIN", vin]] : []),
    ["Manufacturer", info.Manufacturer],
    ["Body", info.BodyClass],
    ["Doors", info.Doors],
    ["Engine", [info.DisplacementL && `${Number(info.DisplacementL).toFixed(1)} L`, info.EngineCylinders && `${info.EngineCylinders} cyl`, info.EngineHP && `${info.EngineHP} hp`].filter(Boolean).join(", ")],
    ["Trim", info.Trim],
    ["Fuel", info.FuelTypePrimary],
    ["Transmission", info.TransmissionStyle],
    ["Drive", info.DriveType],
    ["Built in", [info.PlantCity, info.PlantCountry].filter(Boolean).join(", ")],
  ];
  const dl = el("dl", { className: "specs" });
  for (const [k, v] of specs) dl.append(el("dt", {}, k), el("dd", {}, valueOrDash(v)));
  sheetBody.append(dl);
}

function loadRecalls(vehicle) {
  if (vehicle.recallLoading || vehicle.recalls !== null || vehicle.recallError) return;
  vehicle.recallLoading = true;
  const { info } = vehicle;
  fetchRecalls(info.Make, info.Model, info.ModelYear)
    .then((recalls) => { vehicle.recalls = recalls; })
    .catch((err) => { vehicle.recallError = err.message; })
    .finally(() => {
      vehicle.recallLoading = false;
      if (current === vehicle && sheetTab === "recalls") renderSheetBody();
    });
}

function renderRecalls(vehicle) {
  if (vehicle.recalls === null && !vehicle.recallError) {
    loadRecalls(vehicle);
    sheetBody.append(el("p", { className: "muted" }, "Loading recalls…"));
    return;
  }
  if (vehicle.recallError) {
    sheetBody.append(el("p", { className: "warn" }, `Couldn't load recalls: ${vehicle.recallError}.`));
    return;
  }
  const recalls = vehicle.recalls;
  if (recalls.length === 0) {
    sheetBody.append(el("p", { className: "muted" }, "No recalls found for this make, model and year."));
    return;
  }
  sheetBody.append(el("p", { className: "muted" }, `${recalls.length} recall${recalls.length === 1 ? "" : "s"} for this make, model and year.`));
  const ul = el("ul", { className: "recalls" });
  for (const r of recalls.slice(0, 25)) {
    const li = el("li");
    li.append(el("strong", {}, r.Component || "Recall"));
    li.append(el("p", {}, r.Summary || ""));
    if (r.Consequence) li.append(el("p", { className: "muted" }, `Risk: ${r.Consequence}`));
    if (r.NHTSACampaignNumber) li.append(el("p", { className: "muted" }, `Campaign ${r.NHTSACampaignNumber}`));
    ul.append(li);
  }
  sheetBody.append(ul);
  if (recalls.length > 25) {
    sheetBody.append(el("p", { className: "muted" }, `Showing 25 of ${recalls.length}. Check nhtsa.gov/recalls for the rest.`));
  }
}

// ---------- Lookup ----------

async function lookup(rawVin) {
  const vin = normalizeVin(rawVin);
  vinInput.value = vin;
  if (!isValidVinFormat(vin)) {
    setStatus("A VIN is 17 letters and numbers, with no I, O or Q.", true);
    return false;
  }
  setStatus("Looking up car…");
  try {
    const info = await decodeVin(vin);
    if (!info.Make && !info.ModelYear && !info.Model) {
      setStatus("NHTSA doesn't recognise this VIN. Check it and try again.", true);
      sound.error();
      return false;
    }
    setStatus("");
    openVehicle(buildVehicle(vin, info));
    return true;
  } catch (err) {
    setStatus(`Couldn't look that up: ${err.message}. Check your connection and try again.`, true);
    sound.error();
    return false;
  }
}

$("type-vin").addEventListener("click", () => vinDialog.showModal());
$("vin-close").addEventListener("click", () => vinDialog.close());
$("vin-form").addEventListener("submit", (e) => {
  e.preventDefault();
  vinDialog.close();
  lookup(vinInput.value);
});

// ---------- Pick the car by hand (no VIN) ----------

// NHTSA vehicle type for each body-style choice the user can pick.
const BODY_TYPES = [
  { type: "car", label: "Car" },
  { type: "mpv", label: "SUV or van" },
  { type: "truck", label: "Pickup" },
];
const MAKES_URL = (type) =>
  `https://vpic.nhtsa.dot.gov/api/vehicles/GetMakesForVehicleType/${type}?format=json`;
const MODELS_URL = (type, makeId, year) =>
  `https://vpic.nhtsa.dot.gov/api/vehicles/GetModelsForMakeIdYear/makeId/${makeId}/modelyear/${year}/vehicletype/${type}?format=json`;
const YEAR_MIN = 1991;
const YEAR_MAX = 2026;
// Real brands only. NHTSA also lists custom builders and fleet firms.
const REAL_MAKES = new Set([
  "ACURA", "ALFA ROMEO", "ASTON MARTIN", "AUDI", "BENTLEY", "BMW", "BUGATTI", "BUICK",
  "BYD", "CADILLAC", "CHECKER", "CHEVROLET", "CHRYSLER", "DAEWOO", "DAIHATSU", "DATSUN",
  "DELOREAN", "DODGE", "EAGLE", "FERRARI", "FIAT", "FISKER", "FORD", "GENESIS", "GEO",
  "GMC", "HOLDEN", "HONDA", "HUMMER", "HYUNDAI", "INFINITI", "ISUZU", "JAGUAR", "JEEP",
  "KARMA", "KIA", "KOENIGSEGG", "LAMBORGHINI", "LANCIA", "LAND ROVER", "LEXUS", "LINCOLN",
  "LOTUS", "LUCID", "MASERATI", "MAYBACH", "MAZDA", "MCLAREN", "MERCEDES-BENZ", "MERCURY",
  "MERKUR", "MINI", "MITSUBISHI", "MORGAN", "NISSAN", "OLDSMOBILE", "OPEL", "PAGANI",
  "PEUGEOT", "PLYMOUTH", "POLESTAR", "PONTIAC", "PORSCHE", "RAM", "RENAULT", "RIVIAN",
  "ROLLS-ROYCE", "SAAB", "SATURN", "SCION", "SMART", "SUBARU", "SUZUKI", "TESLA", "TOYOTA",
  "TRIUMPH", "VOLKSWAGEN", "VOLVO", "YUGO", "ZEEKR",
]);

const idDialog = $("id-dialog");
const idList = $("id-list");
const idTitle = $("id-title");
const idYear = $("id-year");
const idGo = $("id-go");
const idBack = $("id-back");
const idMakesByType = {};
let idState = { type: null, make: null, year: null };

for (let y = YEAR_MAX; y >= YEAR_MIN; y--) idYear.append(el("option", { value: String(y) }, String(y)));

async function loadMakes(type) {
  if (idMakesByType[type]) return idMakesByType[type];
  const res = await fetch(MAKES_URL(type));
  if (!res.ok) throw new Error(`NHTSA answered ${res.status}`);
  const { Results } = await res.json();
  const byName = new Map();
  for (const r of Results) {
    const name = (r.MakeName || "").trim();
    if (REAL_MAKES.has(name.toUpperCase()) && !byName.has(name)) byName.set(name, r.MakeId);
  }
  idMakesByType[type] = [...byName].map(([name, id]) => ({ name, id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return idMakesByType[type];
}

function idRow(label, onPick) {
  const btn = el("button", { type: "button", className: "item" });
  btn.append(el("span", { className: "item-text" }, label));
  btn.addEventListener("click", onPick);
  const li = el("li");
  li.append(btn);
  return li;
}

// Steps: "make" -> "year" -> "model". Back moves one step up.
function setIdStep(title, { rows = [], step, yearOn = false }) {
  idTitle.textContent = title;
  idList.replaceChildren(...rows);
  idBack.hidden = step === "type";
  idYear.parentElement.hidden = !yearOn;
  idGo.hidden = !yearOn;
  idGo.disabled = !yearOn || !idYear.value;
  idStep = step;
}
let idStep = "type";

function openIdentify() {
  idYear.value = "";
  if (!idDialog.open) idDialog.showModal();
  showTypes();
}

function showTypes() {
  idState = { type: null, make: null, year: null };
  setIdStep("What kind of car?", {
    step: "type",
    rows: BODY_TYPES.map((b) => idRow(b.label, () => showMakes(b.type))),
  });
}

async function showMakes(type) {
  idState = { type, make: null, year: null };
  idYear.value = "";
  setIdStep("Which make?", { step: "make", rows: [el("li", {}, "Loading…")] });
  try {
    const makes = await loadMakes(type);
    setIdStep("Which make?", {
      step: "make",
      rows: makes.map((m) => idRow(titleCase(m.name), () => showYears(m))),
    });
  } catch (err) {
    setIdStep("Which make?", {
      step: "make",
      rows: [el("li", { className: "muted" }, `Couldn't load makes: ${err.message}`)],
    });
  }
}

function showYears(make) {
  idState = { ...idState, make, year: null };
  idYear.value = "";
  setIdStep(`${titleCase(make.name)}: which year?`, { step: "year", yearOn: true });
}

async function showModels(make, year) {
  idState = { ...idState, make, year };
  setIdStep(`${titleCase(make.name)} ${year}: which model?`, {
    step: "model",
    rows: [el("li", {}, "Loading…")],
  });
  try {
    const res = await fetch(MODELS_URL(idState.type, make.id, year));
    if (!res.ok) throw new Error(`NHTSA answered ${res.status}`);
    const { Results } = await res.json();
    const names = [...new Set(Results.map((r) => r.Model_Name))].sort();
    if (!names.length) {
      setIdStep(`No ${titleCase(make.name)} cars for ${year}`, { step: "model" });
      return;
    }
    setIdStep(`${titleCase(make.name)} ${year}: which model?`, {
      step: "model",
      rows: names.map((n) => idRow(n, () => finishIdentify(make, n, year))),
    });
  } catch (err) {
    setIdStep(`Couldn't load models: ${err.message}`, { step: "model" });
  }
}

function finishIdentify(make, model, year) {
  const info = { Make: make.name, Model: model, ModelYear: String(year) };
  const key = `look:${info.Make}|${info.Model}|${info.ModelYear}`;
  idDialog.close();
  openVehicle(buildVehicle(key, info));
}

idYear.addEventListener("change", () => {
  idGo.disabled = !idYear.value;
});
idGo.addEventListener("click", () => {
  if (idState.make && idYear.value) showModels(idState.make, idYear.value);
});
idBack.addEventListener("click", () => {
  if (idStep === "model") showYears(idState.make);
  else if (idStep === "year") showMakes(idState.type);
  else showTypes();
});
$("id-close").addEventListener("click", () => idDialog.close());

// ---------- OCR ----------

function loadOcr() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      if (!window.Tesseract) {
        await new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.src = TESSERACT_URL;
          s.onload = resolve;
          s.onerror = () => reject(new Error("couldn't load the text reader"));
          document.head.append(s);
        });
      }
      const worker = await window.Tesseract.createWorker("eng");
      await worker.setParameters({ tessedit_char_whitelist: "ABCDEFGHJKLMNPRSTUVWXYZ0123456789" })
        .catch(() => {});
      return worker;
    })();
    ocrWorkerPromise.catch(() => { ocrWorkerPromise = null; });
  }
  return ocrWorkerPromise;
}

function captureFrame() {
  if (!cam.videoWidth) return null;
  const scale = Math.min(1, 1000 / cam.videoWidth);
  frameCanvas.width = Math.round(cam.videoWidth * scale);
  frameCanvas.height = Math.round(cam.videoHeight * scale);
  frameCanvas.getContext("2d").drawImage(cam, 0, 0, frameCanvas.width, frameCanvas.height);
  return frameCanvas;
}

// ---------- Camera and hold-to-scan ----------

// Some phone browsers refuse the back-camera constraint with NotSupportedError,
// so fall back to any camera before giving up.
const CAMERA_TRIES = [
  { video: { facingMode: { ideal: "environment" } }, audio: false },
  { video: true, audio: false },
];

async function openCameraStream() {
  let lastErr = null;
  for (const constraints of CAMERA_TRIES) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      if (err.name === "NotAllowedError" || err.name === "SecurityError") break;
    }
  }
  throw lastErr;
}

async function startCamera() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    camMsg.textContent = "The camera needs the secure https site. Open WAiNK it from its https link, or type the VIN.";
    return;
  }
  try {
    const stream = await openCameraStream();
    cam.srcObject = stream;
    await cam.play();
    camMsg.hidden = true;
    scanBtn.disabled = false;
  } catch (err) {
    const denied = err.name === "NotAllowedError" || err.name === "SecurityError";
    camMsg.textContent = denied
      ? "Camera access was blocked. Allow it in your browser settings, or type the VIN."
      : `Couldn't start the camera (${err.name || "unknown error"}). Type the VIN instead.`;
  }
}

// Read frames until a VIN with a valid check digit appears, or the hold ends.
// A VIN that's only well-formed is accepted once it shows up in two frames in a row.
async function holdScan(token) {
  const deadline = Date.now() + HOLD_TIMEOUT_MS;
  let lastCandidate = null;
  setStatus("Scanning… keep holding, point at the VIN plate");
  const worker = await loadOcr();
  while (holdToken === token && Date.now() < deadline) {
    const frame = captureFrame();
    if (!frame) { await sleep(150); continue; }
    const { data } = await worker.recognize(frame);
    const vin = extractVin(data.text);
    if (vin) return vin;
    // A well-formed word that fails the check digit is accepted only when it repeats in two frames.
    const weak = extractVinCandidates(data.text)[0] || null;
    if (weak && weak === lastCandidate) return weak;
    lastCandidate = weak;
  }
  return null;
}

function startHold(e) {
  if (scanBtn.disabled || holdToken) return;
  if (e && e.type === "keydown" && e.repeat) return;
  e?.preventDefault();
  sound.unlock();
  const token = {};
  holdToken = token;
  holdSweep = sound.sweep(HOLD_TIMEOUT_MS / 1000);
  navigator.vibrate?.(20);
  scanBtn.classList.add("holding");
  viewfinder.classList.add("scanning");
  holdScan(token)
    .then((vin) => {
      if (holdToken !== token) return; // released early: nothing to show
      endHold();
      if (vin) {
        sound.success();
        navigator.vibrate?.([40, 60, 40]);
        lookup(vin);
      } else {
        openIdentify();
      }
    })
    .catch((err) => {
      if (holdToken !== token) return;
      endHold();
      sound.error();
      setStatus(`Scan failed: ${err.message}. You can still type the VIN.`, true);
    });
}

function endHold() {
  holdToken = null;
  holdSweep?.stop();
  holdSweep = null;
  scanBtn.classList.remove("holding");
  viewfinder.classList.remove("scanning");
}

function releaseHold(e) {
  if (!holdToken) return;
  e?.preventDefault?.();
  endHold();
  setStatus("");
}

scanBtn.addEventListener("pointerdown", startHold);
scanBtn.addEventListener("pointerup", releaseHold);
scanBtn.addEventListener("pointerleave", releaseHold);
scanBtn.addEventListener("pointercancel", releaseHold);
scanBtn.addEventListener("keydown", (e) => {
  if (e.key === " " || e.key === "Enter") startHold(e);
});
scanBtn.addEventListener("keyup", (e) => {
  if (e.key === " " || e.key === "Enter") releaseHold(e);
});
scanBtn.addEventListener("contextmenu", (e) => e.preventDefault());

// ---------- Sound toggle ----------

function renderMute() {
  muteBtn.setAttribute("aria-pressed", String(sound.isMuted()));
}
muteBtn.addEventListener("click", () => {
  sound.setMuted(!sound.isMuted());
  renderMute();
});

// ---------- Tutorial ----------

const TUTORIAL_KEY = "waink.tutorialDone";
const TUTORIAL = [
  { art: "scan", title: "Point at a car", text: "Frame the car's front or back plate in the box." },
  { art: "hold", title: "Hold to scan", text: "Press and hold the Scan button while the camera reads the VIN." },
  { art: "look", title: "Pick the car", text: "If no VIN reads, the app guesses the car from its look. Tap the right one, then its year." },
  { art: "sheet", title: "See the details", text: "You get the estimated value and any recalls." },
  { art: "collection", title: "Build your collection", text: "Tap Add to collection. Your total value updates on the Collection tab." },
];
const TUT_ART = {
  scan: `<svg viewBox="0 0 120 80"><rect x="6" y="6" width="108" height="68" rx="10" fill="#f4f6f9"/><path d="M20 22v-6h6M100 16h-6v6M20 58v6h6M100 64h-6v-6" fill="none" stroke="#0b0d10" stroke-width="3" stroke-linecap="round"/><rect x="40" y="32" width="40" height="16" rx="3" fill="#fff" stroke="#0b0d10" stroke-width="2"/></svg>`,
  hold: `<svg viewBox="0 0 120 80"><rect x="30" y="16" width="60" height="48" rx="24" fill="#0b0d10"/><text x="60" y="46" font-size="14" text-anchor="middle" fill="#fff" font-family="sans-serif">Hold</text></svg>`,
  look: `<svg viewBox="0 0 120 80"><rect x="14" y="14" width="92" height="16" rx="8" fill="#0b0d10"/><rect x="14" y="38" width="92" height="16" rx="8" fill="#f4f6f9"/><rect x="14" y="60" width="92" height="14" rx="7" fill="#f4f6f9"/></svg>`,
  sheet: `<svg viewBox="0 0 120 80"><rect x="20" y="6" width="80" height="68" rx="12" fill="#f4f6f9"/><rect x="32" y="18" width="56" height="10" rx="5" fill="#0b0d10"/><rect x="32" y="36" width="40" height="8" rx="4" fill="#c9ced8"/><rect x="32" y="52" width="56" height="12" rx="6" fill="#0b0d10"/></svg>`,
  collection: `<svg viewBox="0 0 120 80"><rect x="8" y="10" width="48" height="26" rx="6" fill="#f4f6f9"/><rect x="64" y="10" width="48" height="26" rx="6" fill="#f4f6f9"/><rect x="8" y="44" width="104" height="26" rx="6" fill="#0b0d10"/></svg>`,
};
const tutorial = $("tutorial");
let tutStep = 0;

function renderTutorial() {
  const s = TUTORIAL[tutStep];
  $("tut-count").textContent = `${tutStep + 1} of ${TUTORIAL.length}`;
  $("tut-art").innerHTML = TUT_ART[s.art];
  $("tut-title").textContent = s.title;
  $("tut-text").textContent = s.text;
  $("tut-back").hidden = tutStep === 0;
  $("tut-next").textContent = tutStep === TUTORIAL.length - 1 ? "I understand" : "Next";
}
function finishTutorial() {
  localStorage.setItem(TUTORIAL_KEY, "1");
  tutorial.close();
}
$("tut-next").addEventListener("click", () => {
  if (tutStep === TUTORIAL.length - 1) return finishTutorial();
  tutStep += 1;
  renderTutorial();
});
$("tut-back").addEventListener("click", () => {
  tutStep = Math.max(0, tutStep - 1);
  renderTutorial();
});
$("tut-skip").addEventListener("click", finishTutorial);

function maybeShowTutorial() {
  if (localStorage.getItem(TUTORIAL_KEY)) return;
  tutStep = 0;
  renderTutorial();
  tutorial.showModal();
}

// ---------- Start ----------

renderMute();
renderCollection();
showView("scan");
startCamera();
maybeShowTutorial();
