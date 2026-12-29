import { normalizeVin, isValidVinFormat, checkDigitMatches, extractVin, extractVinCandidates } from "./vin.js";
import { sound } from "./sound.js";
import { classifyCar } from "./classify.js";

const DECODE_URL = (vin) =>
  `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${vin}?format=json`;
const RECALLS_URL = (make, model, year) =>
  `https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}&modelYear=${encodeURIComponent(year)}`;
const MODELS_YEAR_URL = (make, year) =>
  `https://vpic.nhtsa.dot.gov/api/vehicles/GetModelsForMakeYear/make/${encodeURIComponent(make)}/modelyear/${year}?format=json`;
const YEARS_FROM = 1991;          // oldest year the classifier's labels cover
const YEARS_TO = 2026;            // newest model year to offer
const YEARS_KEY = "waink.years";
const YEARS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
const COLLECTION_KEY = "waink.collection";
const MAX_COLLECTION = 200;
const HOLD_TIMEOUT_MS = 12000;
const PAGES = ["Specs", "Recalls"];

const $ = (id) => document.getElementById(id);
const cam = $("cam");
const camMsg = $("cam-msg");
const scanBtn = $("scan");
const statusEl = $("status");
const vinInput = $("vin");
const card = $("card");
const page = $("page");
const pageLabel = $("page-label");
const list = $("list");
const countEl = $("count");
const clearBtn = $("clear");
const muteBtn = $("mute");
const frameCanvas = document.createElement("canvas");

let stream = null;
let holdToken = null;      // set while the scan button is held
let holdSweep = null;      // sound handle for the rising hold tone
let ocrWorkerPromise = null;
let current = null;        // vehicle shown in the card
let pageIndex = 0;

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

function titleOf(info) {
  return [info.ModelYear, info.Make, info.Model].filter(Boolean)
    .map((s) => s.toString().toUpperCase()).join(" ") || "Vehicle";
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
  if (!checkDigitMatches(vin)) {
    warnings.push("The check digit doesn't match. Re-check the VIN, or this may be a non-North-American car.");
  }
  return { vin, info, warnings, recalls: null, recallError: null };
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

function remember(vin, info) {
  collection = [{ vin, info, at: Date.now() }, ...collection.filter((e) => e.vin !== vin)]
    .slice(0, MAX_COLLECTION);
  saveCollection();
  renderCollection();
}

function renderCollection() {
  list.replaceChildren();
  for (const entry of collection) {
    const btn = el("button", { type: "button", className: "item" });
    btn.append(el("span", { className: "item-title" }, titleOf(entry.info)));
    btn.append(el("span", { className: "item-vin" }, entry.vin));
    btn.addEventListener("click", () => openVehicle(buildVehicle(entry.vin, entry.info)));
    list.append(el("li", {}, ""));
    list.lastElementChild.append(btn);
  }
  countEl.textContent = String(collection.length);
  clearBtn.hidden = collection.length === 0;
}

clearBtn.addEventListener("click", () => {
  if (!confirm("Clear your whole collection?")) return;
  collection = [];
  saveCollection();
  renderCollection();
});

// ---------- Card ----------

function openVehicle(vehicle) {
  current = vehicle;
  pageIndex = 0;
  $("card-title").textContent = titleOf(vehicle.info);
  card.hidden = false;
  renderPage();
  card.scrollIntoView({ behavior: "smooth", block: "start" });
  if (vehicle.recalls === null && !vehicle.recallLoading) {
    vehicle.recallLoading = true;
    const { info } = vehicle;
    fetchRecalls(info.Make, info.Model, info.ModelYear)
      .then((recalls) => { vehicle.recalls = recalls; })
      .catch((err) => { vehicle.recallError = err.message; })
      .finally(() => {
        vehicle.recallLoading = false;
        if (current === vehicle) renderPage();
      });
  }
}

function renderPage() {
  if (!current) return;
  page.replaceChildren();
  pageLabel.textContent = `${PAGES[pageIndex]} · ${pageIndex + 1} of ${PAGES.length}`;
  $("prev").disabled = pageIndex === 0;
  $("next").disabled = pageIndex === PAGES.length - 1;
  if (pageIndex === 0) renderSpecs(current);
  else renderRecalls(current);
}

function renderSpecs({ vin, info, warnings }) {
  for (const w of warnings) page.append(el("p", { className: "warn" }, w));
  const specs = [
    ["VIN", vin],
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
  page.append(dl);
}

function renderRecalls(vehicle) {
  if (vehicle.recallLoading || (vehicle.recalls === null && !vehicle.recallError)) {
    page.append(el("p", { className: "hint" }, "Loading recalls…"));
    return;
  }
  if (vehicle.recallError) {
    page.append(el("p", { className: "warn" }, `Couldn't load recalls: ${vehicle.recallError}.`));
    return;
  }
  const recalls = vehicle.recalls;
  if (recalls.length === 0) {
    page.append(el("p", { className: "hint" }, "No recalls found for this make, model and year. Recall data is by model, so it can miss specific cars."));
    return;
  }
  page.append(el("p", { className: "hint" }, `${recalls.length} recall${recalls.length === 1 ? "" : "s"} for this make, model and year.`));
  const ul = el("ul", { className: "recalls" });
  for (const r of recalls.slice(0, 25)) {
    const li = el("li");
    li.append(el("strong", {}, r.Component || "Recall"));
    li.append(el("p", {}, r.Summary || ""));
    if (r.Consequence) li.append(el("p", { className: "hint" }, `Risk: ${r.Consequence}`));
    if (r.NHTSACampaignNumber) li.append(el("p", { className: "hint" }, `Campaign ${r.NHTSACampaignNumber}`));
    ul.append(li);
  }
  page.append(ul);
  if (recalls.length > 25) {
    page.append(el("p", { className: "hint" }, `Showing 25 of ${recalls.length}. Check nhtsa.gov/recalls for the rest.`));
  }
}

$("prev").addEventListener("click", () => { pageIndex = Math.max(0, pageIndex - 1); renderPage(); });
$("next").addEventListener("click", () => { pageIndex = Math.min(PAGES.length - 1, pageIndex + 1); renderPage(); });
$("close").addEventListener("click", () => { current = null; card.hidden = true; });

// ---------- Lookup ----------

async function lookup(rawVin) {
  const vin = normalizeVin(rawVin);
  vinInput.value = vin;
  if (!isValidVinFormat(vin)) {
    setStatus("A VIN is 17 letters and numbers, with no I, O or Q.", true);
    return false;
  }
  setStatus("Looking up VIN…");
  try {
    const info = await decodeVin(vin);
    if (!info.Make && !info.ModelYear && !info.Model) {
      setStatus("NHTSA doesn't recognise this VIN. Check it and try again.", true);
      sound.error();
      return false;
    }
    setStatus("");
    hideIdentify();
    remember(vin, info);
    openVehicle(buildVehicle(vin, info));
    return true;
  } catch (err) {
    setStatus(`Couldn't look that up: ${err.message}. Check your connection and try again.`, true);
    sound.error();
    return false;
  }
}

$("vin-form").addEventListener("submit", (e) => {
  e.preventDefault();
  lookup(vinInput.value);
});

// ---------- Identify by look (fallback when the plate can't be read) ----------

const identifyBox = $("identify");
const identifyBtn = $("identify-btn");
const shortlistEl = $("shortlist");
let identifyPhoto = null;  // photo the user picked when the plate scan failed

function showIdentify(photo) {
  identifyPhoto = photo ?? null;
  identifyBox.hidden = false;
  shortlistEl.hidden = true;
  shortlistEl.replaceChildren();
}

function hideIdentify() {
  identifyPhoto = null;
  identifyBox.hidden = true;
  shortlistEl.hidden = true;
  shortlistEl.replaceChildren();
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// Build every model and year NHTSA lists for a make, from YEARS_FROM to YEARS_TO.
async function fetchMakeYears(make) {
  const years = Array.from({ length: YEARS_TO - YEARS_FROM + 1 }, (_, i) => YEARS_FROM + i);
  const rows = await Promise.all(years.map(async (y) => {
    const res = await fetch(MODELS_YEAR_URL(make, y));
    if (!res.ok) throw new Error(`model lookup returned ${res.status}`);
    return { y, results: (await res.json()).Results || [] };
  }));
  const models = {};
  for (const { y, results } of rows) {
    for (const r of results) {
      if (!r.Model_Name) continue;
      const key = norm(r.Model_Name);
      (models[key] ??= { name: r.Model_Name, years: [] }).years.push(y);
    }
  }
  return models;
}

function loadYearStore() {
  try {
    return JSON.parse(localStorage.getItem(YEARS_KEY) || "{}");
  } catch {
    return {};
  }
}

// Years NHTSA lists for this make and model, newest first. Cached per make for a week,
// so new model years show up without a code change. A stale cache is used if NHTSA is down.
async function vehicleYears(make, model) {
  const makeKey = norm(make);
  const store = loadYearStore();
  let entry = store[makeKey];
  if (!entry || Date.now() - entry.at > YEARS_TTL_MS) {
    try {
      entry = { at: Date.now(), models: await fetchMakeYears(make) };
      store[makeKey] = entry;
      try { localStorage.setItem(YEARS_KEY, JSON.stringify(store)); } catch { /* storage full */ }
    } catch (err) {
      if (!entry) throw err;
    }
  }
  const target = norm(model);
  const key = Object.keys(entry.models).find((k) => k === target)
    ?? Object.keys(entry.models).filter((k) => k.includes(target) || (k.length >= 3 && target.includes(k)))
      .sort((a, b) => Math.abs(a.length - target.length) - Math.abs(b.length - target.length))[0];
  if (!key) return null;
  const hit = entry.models[key];
  return { name: hit.name, years: [...hit.years].sort((a, b) => b - a) };
}

// After the model is picked, the user chooses the year from NHTSA's list for it.
async function openIdentified(candidate) {
  setStatus("Loading model years…");
  let found;
  try {
    found = await vehicleYears(candidate.make, candidate.model);
  } catch (err) {
    setStatus(`Couldn't load model years: ${err.message}. Type the VIN instead.`, true);
    return;
  }
  setStatus("");
  if (!found) {
    setStatus(`NHTSA has no ${candidate.make} ${candidate.model} listed. Type the VIN instead.`, true);
    return;
  }
  showYearPicker(candidate.make, found);
}

function showYearPicker(make, found) {
  shortlistEl.replaceChildren();
  shortlistEl.append(el("p", { className: "hint" }, `${make} ${found.name}: which year? Check the badge or the VIN plate.`));
  const grid = el("div", { className: "years" });
  for (const y of found.years) {
    const btn = el("button", { type: "button", className: "btn ghost" }, String(y));
    btn.addEventListener("click", () => {
      hideIdentify();
      openVehicle({
        vin: null,
        info: { Make: make, Model: found.name, ModelYear: String(y) },
        warnings: ["Identified from its look, not from the VIN, so the model or year may be wrong. Check the VIN plate before you trust the recalls."],
        recalls: null,
        recallError: null,
      });
    });
    grid.append(btn);
  }
  shortlistEl.append(grid);
  shortlistEl.hidden = false;
}

function renderShortlist(top) {
  shortlistEl.replaceChildren();
  shortlistEl.append(el("p", { className: "hint" }, "Not sure. Tap the closest match."));
  const ul = el("ul", { className: "list" });
  for (const c of top) {
    const btn = el("button", { type: "button", className: "item" });
    btn.append(el("span", { className: "item-title" }, `${c.make} ${c.model}`));
    btn.append(el("span", { className: "item-vin" }, `${Math.round(c.p * 100)}% match`));
    btn.addEventListener("click", () => openIdentified(c));
    const li = el("li");
    li.append(btn);
    ul.append(li);
  }
  shortlistEl.append(ul);
  shortlistEl.hidden = false;
}

async function identify() {
  identifyBtn.disabled = true;
  try {
    const source = identifyPhoto ? await createImageBitmap(identifyPhoto) : captureFrame();
    if (!source) {
      setStatus("Point the camera at the car, or pick a photo, then try again.", true);
      return;
    }
    setStatus("Identifying the car on your device… (first run downloads about 90 MB)");
    const { top, confident } = await classifyCar(source);
    setStatus("");
    if (confident) {
      sound.success();
      await openIdentified(top[0]);
    } else {
      renderShortlist(top);
      setStatus("Couldn't be sure which car this is.");
    }
  } catch (err) {
    setStatus(`Couldn't identify the car: ${err.message}. You can still type the VIN.`, true);
    sound.error();
  } finally {
    identifyBtn.disabled = false;
  }
}

identifyBtn.addEventListener("click", identify);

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

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    camMsg.textContent = "The camera isn't available in this browser. Type the VIN or scan a photo.";
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    cam.srcObject = stream;
    await cam.play();
    camMsg.hidden = true;
    scanBtn.disabled = false;
  } catch (err) {
    const denied = err.name === "NotAllowedError" || err.name === "SecurityError";
    camMsg.textContent = denied
      ? "Camera access was blocked. Allow it in your browser settings, or type the VIN."
      : "Couldn't start the camera. Type the VIN or scan a photo.";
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
  $("viewfinder").classList.add("scanning");
  holdScan(token)
    .then((vin) => {
      if (holdToken !== token) return; // released early: nothing to show
      endHold();
      if (vin) {
        sound.success();
        navigator.vibrate?.([40, 60, 40]);
        lookup(vin);
      } else {
        sound.error();
        setStatus("No VIN found. Hold steady, get closer, and try better light.", true);
        showIdentify(null);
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
  $("viewfinder").classList.remove("scanning");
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

// ---------- Photo fallback ----------

async function scanPhoto(file) {
  setStatus("Reading the photo on your device… (first scan downloads the reader, about 10 MB)");
  try {
    const worker = await loadOcr();
    const { data } = await worker.recognize(file);
    const vin = extractVin(data.text);
    if (!vin) {
      setStatus("No VIN found in that photo. Try closer, in better light, or type it in.", true);
      showIdentify(file);
      sound.error();
      return;
    }
    sound.success();
    await lookup(vin);
  } catch (err) {
    setStatus(`Photo scan failed: ${err.message}. You can still type the VIN.`, true);
  }
}

$("photo-btn").addEventListener("click", () => $("photo").click());
$("photo").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) scanPhoto(file);
});

// ---------- Sound toggle ----------

function renderMute() {
  muteBtn.textContent = sound.isMuted() ? "Sound off" : "Sound on";
  muteBtn.setAttribute("aria-pressed", String(sound.isMuted()));
}
muteBtn.addEventListener("click", () => {
  sound.setMuted(!sound.isMuted());
  renderMute();
});

// ---------- Start ----------

renderMute();
renderCollection();
startCamera();
