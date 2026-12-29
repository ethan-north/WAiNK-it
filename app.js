import { normalizeVin, isValidVinFormat, checkDigitMatches, extractVin } from "./vin.js";

const DECODE_URL = (vin) =>
  `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${vin}?format=json`;
const RECALLS_URL = (make, model, year) =>
  `https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}&modelYear=${encodeURIComponent(year)}`;
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const resultEl = $("result");
const vinInput = $("vin");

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

async function decodeVin(vin) {
  const res = await fetch(DECODE_URL(vin));
  if (!res.ok) throw new Error(`Decoder returned ${res.status}`);
  const data = await res.json();
  const r = data.Results?.[0];
  if (!r) throw new Error("No data returned for this VIN");
  return r;
}

async function fetchRecalls(make, model, year) {
  if (!make || !model || !year) return [];
  const res = await fetch(RECALLS_URL(make, model, year));
  if (!res.ok) throw new Error(`Recall lookup returned ${res.status}`);
  const data = await res.json();
  return data.results || [];
}

function renderResult(vin, info, recalls, warnings) {
  resultEl.replaceChildren();

  const title = [info.ModelYear, info.Make, info.Model].filter(Boolean)
    .map((s) => s.toString().toUpperCase()).join(" ") || "Vehicle";
  resultEl.append(el("h2", {}, title));
  if (info.Trim) resultEl.append(el("p", { className: "hint" }, info.Trim));

  for (const w of warnings) resultEl.append(el("p", { className: "warn" }, w));

  const specs = [
    ["VIN", vin],
    ["Manufacturer", info.Manufacturer],
    ["Body", info.BodyClass],
    ["Doors", info.Doors],
    ["Engine", [info.DisplacementL && `${Number(info.DisplacementL).toFixed(1)} L`, info.EngineCylinders && `${info.EngineCylinders} cyl`, info.EngineHP && `${info.EngineHP} hp`].filter(Boolean).join(", ")],
    ["Fuel", info.FuelTypePrimary],
    ["Transmission", info.TransmissionStyle],
    ["Drive", info.DriveType],
    ["Built in", [info.PlantCity, info.PlantCountry].filter(Boolean).join(", ")],
  ];
  const dl = el("dl", { className: "specs" });
  for (const [k, v] of specs) {
    dl.append(el("dt", {}, k), el("dd", {}, valueOrDash(v)));
  }
  resultEl.append(dl);

  const recallHead = el("h3", {}, `Recalls (${recalls.length})`);
  resultEl.append(recallHead);
  if (recalls.length === 0) {
    resultEl.append(el("p", { className: "hint" }, "No recalls found for this make, model and year. Recall data is by model, so it can miss specific cars."));
  } else {
    const list = el("ul", { className: "recalls" });
    for (const r of recalls.slice(0, 25)) {
      const li = el("li");
      li.append(el("strong", {}, r.Component || "Recall"));
      li.append(el("p", {}, r.Summary || ""));
      if (r.Consequence) li.append(el("p", { className: "hint" }, `Risk: ${r.Consequence}`));
      if (r.NHTSACampaignNumber) {
        li.append(el("p", { className: "hint" }, `Campaign ${r.NHTSACampaignNumber}`));
      }
      list.append(li);
    }
    resultEl.append(list);
    if (recalls.length > 25) {
      resultEl.append(el("p", { className: "hint" }, `Showing 25 of ${recalls.length}. Check nhtsa.gov/recalls for the rest.`));
    }
  }
  resultEl.hidden = false;
}

async function lookup(rawVin) {
  const vin = normalizeVin(rawVin);
  vinInput.value = vin;
  if (!isValidVinFormat(vin)) {
    setStatus("A VIN is 17 letters and numbers, with no I, O or Q.", true);
    return;
  }
  resultEl.hidden = true;
  setStatus("Looking up VIN…");
  try {
    const info = await decodeVin(vin);
    const warnings = [];
    if (info.ErrorCode && info.ErrorCode !== "0") {
      warnings.push(`The decoder flagged a problem: ${info.ErrorText || "check the VIN"}.`);
    }
    if (!checkDigitMatches(vin)) {
      warnings.push("The check digit doesn't match. Re-check the VIN, or this may be a non-North-American car.");
    }
    const recalls = await fetchRecalls(info.Make, info.Model, info.ModelYear);
    setStatus("");
    renderResult(vin, info, recalls, warnings);
  } catch (err) {
    setStatus(`Couldn't look that up: ${err.message}. Check your connection and try again.`, true);
  }
}

let ocrWorkerPromise = null;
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
      return window.Tesseract.createWorker("eng");
    })();
    ocrWorkerPromise.catch(() => { ocrWorkerPromise = null; });
  }
  return ocrWorkerPromise;
}

async function scanPhoto(file) {
  resultEl.hidden = true;
  setStatus("Reading the photo on your device… (first scan downloads the reader, about 10 MB)");
  try {
    const worker = await loadOcr();
    const { data } = await worker.recognize(file);
    const vin = extractVin(data.text);
    if (!vin) {
      setStatus("No VIN found in that photo. Try closer, in better light, or type it in.", true);
      return;
    }
    vinInput.value = vin;
    await lookup(vin);
  } catch (err) {
    setStatus(`Photo scan failed: ${err.message}. You can still type the VIN.`, true);
  }
}

$("vin-form").addEventListener("submit", (e) => {
  e.preventDefault();
  lookup(vinInput.value);
});

$("photo").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) scanPhoto(file);
});
